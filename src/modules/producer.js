const pDefer = require('p-defer');
const utils = require('./utils');
const parsers = require('./message-parsers');
const { ProducerHooks } = require('./hooks');
const { logger } = require('./logger');
const { ConnectionClosedError } = require('./connection');

const ERRORS = {
  TIMEOUT: 'Timeout reached',
};

/**
 * RabbitMQ's Direct Reply-to pseudo-queue. Consuming it (no-ack) on a channel lets requests published on
 * that same channel carry it as `replyTo`; the broker rewrites it to `amq.rabbitmq.reply-to.<suffix>`
 * and routes replies straight back to the channel, with no queue to declare.
 * https://www.rabbitmq.com/docs/direct-reply-to
 */
const DIRECT_REPLY_TO = 'amq.rabbitmq.reply-to';

const loggerAlias = 'arnav_mq:producer';

class ProducerError extends Error {
  constructor({ name, message }) {
    super(message);

    this.name = name;
    this.message = message;

    Error.captureStackTrace(this, this.constructor);
  }
}

class Producer {
  /**
   * @param {import('./connection').Connection} connection
   */
  constructor(connection) {
    /** @type {import('./connection').Connection} */
    this._connection = connection;
    /** @type {ProducerHooks} */
    this.hooks = new ProducerHooks();

    /**
     * Pending RPC requests by correlation ID, across every target queue: all replies arrive on the
     * one Direct Reply-to consumer, which tells them apart by correlation ID only.
     * @type {Map<string, import('p-defer').DeferredPromise<unknown>>}
     */
    this._rpcRequests = new Map();

    /**
     * The Direct Reply-to consumer on the default channel, set up by the first RPC on that channel.
     * @type {{channel: import('amqplib').Channel, ready: Promise<void>}|null}
     */
    this._replyConsumer = null;
  }

  set connection(value) {
    this._connection = value;
  }

  get connection() {
    return this._connection;
  }

  /**
   * The default channel, with the Direct Reply-to consumer on it. The consumer is set up once per
   * channel and shared by concurrent callers; a failed setup is not kept, so the next RPC tries again.
   * @private
   * @return {Promise<import('amqplib').Channel>}
   */
  async _getReplyChannel() {
    const channel = await this._connection.getDefaultChannel();

    let replyConsumer = this._replyConsumer;
    if (replyConsumer?.channel !== channel) {
      replyConsumer = { channel, ready: this._consumeReplies(channel) };
      this._replyConsumer = replyConsumer;
      replyConsumer.ready.catch(() => {
        if (this._replyConsumer === replyConsumer) {
          this._replyConsumer = null;
        }
      });
    }

    await replyConsumer.ready;
    return channel;
  }

  /**
   * Consume Direct Reply-to replies on `channel`. The pending requests were all published on it, so
   * once it closes none of them can get a reply: reject them then. The next RPC sets the consumer up
   * on the new default channel.
   * @private
   * @param {import('amqplib').Channel} channel
   * @return {Promise<void>}
   */
  async _consumeReplies(channel) {
    channel.once('close', () => this._discardRequests());
    await channel.consume(DIRECT_REPLY_TO, (msg) => this._onReply(msg), { noAck: true });
  }

  /**
   * Delivery callback of the Direct Reply-to consumer.
   * @private
   * @param {import('amqplib').Message|null} msg
   */
  _onReply(msg) {
    // amqplib passes null when the broker cancels a consumer. RabbitMQ never cancels a Direct
    // Reply-to consumer: it is not tracked with the queue consumers that it cancels.
    if (msg === null) {
      return;
    }

    const { correlationId } = msg.properties;
    const request = this._rpcRequests.get(correlationId);
    if (request === undefined) {
      logger.warn({
        message: `${loggerAlias} Received an RPC reply with no pending request (timed out, or from a previous session)`,
        params: { correlationId },
      });
      return;
    }

    logger.debug({
      message: `${loggerAlias} < answer`,
      params: { correlationId },
    });

    try {
      request.resolve(parsers.in(msg));
    } catch (e) {
      request.reject(new ProducerError(e));
    }
  }

  /**
   * Reject every pending RPC request with `ConnectionClosedError`, instead of letting them wait out
   * `rpcTimeout` (or forever with `rpcTimeout: 0`). The rejection's `origin` is 'shutdown' after
   * `close()`, 'unexpected' otherwise.
   * @private
   */
  _discardRequests() {
    const requests = [...this._rpcRequests.values()];
    this._rpcRequests.clear();
    if (requests.length === 0) {
      return;
    }

    const origin = this._connection.isClosed ? 'shutdown' : 'unexpected';
    requests.forEach((request) => request.reject(new ConnectionClosedError(origin)));
    logger.warn({
      message: `${loggerAlias} discarded ${requests.length} pending RPC ${
        requests.length === 1 ? 'request' : 'requests'
      } on channel close (${origin})`,
      params: { discardedCount: requests.length, origin },
    });
  }

  /**
   * When an RPC request must have its reply: its own timeout or the default one, from now. `Number()`,
   * since callers also pass the timeout as a string. On the `performance.now()` clock, which a change of
   * the system time does not move.
   * @private
   * @param {object} options
   * @return {number|null} `performance.now()` ms; null means no limit
   */
  _rpcDeadline(options) {
    const timeout = options.rpc ? Number(options.timeout || this._connection.config.rpcTimeout || 0) : 0;
    return timeout > 0 ? performance.now() + timeout : null;
  }

  /**
   * The result of `action`, or the RPC timeout error if `deadline` passes first. Once it has passed,
   * `action` does not run: a late RPC must not connect or publish.
   * @private
   * @param {() => Promise<T>} action
   * @param {number|null} deadline `performance.now()` ms; null means no limit
   * @return {Promise<T>}
   * @template T
   */
  async _beforeDeadline(action, deadline) {
    if (deadline === null) {
      return await action();
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(ERRORS.TIMEOUT);
    }
    return await utils.withTimeout(action(), remaining, 'an RPC reply', () => new Error(ERRORS.TIMEOUT));
  }

  async publishOrSendToQueue(queue, msg, options) {
    const channel = await this._connection.getDefaultChannel();
    return this._publishOn(channel, queue, msg, options);
  }

  /**
   * Publish `msg` on `channel`, through the default exchange or to `queue` as an exchange with
   * `options.routingKey`.
   * @private
   * @param {import('amqplib').Channel} channel
   * @param {string} queue
   * @param {Buffer} msg
   * @param {object} options
   * @return {boolean}
   */
  _publishOn(channel, queue, msg, options) {
    if (!options.routingKey) {
      return channel.sendToQueue(queue, msg, options);
    }
    return channel.publish(queue, options.routingKey, msg, options);
  }

  /**
   * Send message with or without rpc protocol
   * @param  {string} queue   the queue to send `msg` on
   * @param  {any} msg     string, object, number.. anything bufferable/serializable
   * @param  {object} options contain rpc property (if true, enable rpc for this message)
   * @param  {number|null} [deadline] when to give up on the reply, `performance.now()` ms; null means no limit
   * @return {Promise}         Resolves when message is correctly sent, or when response is received when rpc is enabled
   */
  async checkRpc(queue, msg, options, deadline = this._rpcDeadline(options)) {
    // messages are persistent
    options.persistent = true;

    if (!options.rpc) {
      return await this.publishOrSendToQueue(queue, msg, options);
    }

    // generates a correlationId (random uuid) so we know which callback to execute on received response
    options.correlationId = utils.getCorrelationId(options);
    // reply to us if you receive this message!
    options.replyTo = DIRECT_REPLY_TO;
    const { correlationId } = options;

    const channel = await this._beforeDeadline(() => this._getReplyChannel(), deadline);

    // All replies share one consumer, so a correlation ID already pending would be answered with
    // the other request's reply.
    if (this._rpcRequests.has(correlationId)) {
      throw new ProducerError({
        name: 'Error',
        message: `An RPC request with correlationId ${correlationId} is already pending`,
      });
    }

    // Nothing is awaited between registering the request and awaiting its reply, so nothing can
    // reject it unobserved. A channel that closed meanwhile makes the publish throw, which is retryable.
    const request = pDefer();
    this._rpcRequests.set(correlationId, request);
    try {
      this._publishOn(channel, queue, msg, options);
      return await this._beforeDeadline(() => request.promise, deadline);
    } finally {
      if (this._rpcRequests.get(correlationId) === request) {
        this._rpcRequests.delete(correlationId);
      }
    }
  }

  /**
   * @deprecated Use publish instead
   * Ensure channel exists and send message using `checkRpc`
   * @param  {string} queue   The destination queue on which we want to send a message
   * @param  {any} msg     Anything serializable/bufferable
   * @param  {object} options message options (persistent, durable, rpc, etc.)
   * @return {Promise}         checkRpc response
   */
  produce(queue, msg, options) {
    return this.publish(queue, msg, options);
  }

  /**
   * Ensure channel exists and send message using `checkRpc`
   * @param  {string} queue   The destination queue on which we want to send a message
   * @param  {string|object} msg     Anything serializable/bufferable
   * @param  {object} options message options (persistent, durable, rpc, etc.)
   * @return {Promise}         checkRpc response
   */
  async publish(queue, msg, options) {
    // default options are persistent and durable because we do not want to miss any outgoing message
    // unless user specify it
    const settings = { persistent: true, durable: true, ...options };

    let message = msg;
    if (Array.isArray(msg)) {
      message = Object.assign([], msg);
    } else if (typeof msg !== 'string') {
      message = { ...msg };
    }

    // One deadline for the whole RPC: connecting, every retry and the reply. Without it, an RPC would
    // retry forever while the broker is unreachable (`producerMaxRetries: -1`), whatever its timeout.
    return await this._sendToQueue(queue, message, settings, 0, this._rpcDeadline(settings));
  }

  async _sendToQueue(queue, message, settings, currentRetryNumber, deadline) {
    // undefined can't be serialized/buffered :p
    if (!message) {
      // eslint-disable-next-line no-param-reassign
      message = null;
    }

    logger.debug({
      message: `${loggerAlias} [${queue}] > ${message}`,
      params: { queue, message },
    });
    const parsedMessage = parsers.out(message, settings);
    if (settings.rpc) {
      // Set correlation id and replyTo before the trigger, so we have them on the payload going for it.
      settings.correlationId = utils.getCorrelationId(settings);
      settings.replyTo = DIRECT_REPLY_TO;
    }
    try {
      // Make sure we have an initialized connection before triggering the hook.
      await this._beforeDeadline(() => this._connection.getConnection(), deadline);
      await this.hooks.trigger(this, ProducerHooks.beforeProduce, {
        queue,
        message,
        parsedMessage,
        properties: settings,
        currentRetry: currentRetryNumber,
      });

      const result = await this.checkRpc(queue, parsedMessage, settings, deadline);

      await this.hooks.trigger(this, ProducerHooks.afterProduce, {
        queue,
        message,
        parsedMessage,
        properties: settings,
        currentRetry: currentRetryNumber,
        result,
        error: result && result.error ? result.error : undefined,
      });
      return result;
    } catch (error) {
      const shouldRetry = this._shouldRetry(error, currentRetryNumber);
      await this.hooks.trigger(this, ProducerHooks.afterProduce, {
        queue,
        message,
        parsedMessage,
        properties: settings,
        currentRetry: currentRetryNumber,
        shouldRetry,
        error,
      });
      if (!shouldRetry) {
        throw error;
      }

      // add timeout between retries because we don't want to overflow the CPU
      logger.error({
        message: `${loggerAlias} Failed sending message to queue ${queue}: ${error.message}`,
        error,
        params: { queue, message },
      });
      // The wait ends at the deadline at the latest. An RPC that waited until then is over: its next attempt
      // only reports the timeout to the hooks. The clock can't tell, since a timer may fire a moment early.
      const delay = this._connection.config.timeout;
      const remaining = deadline === null ? Infinity : Math.max(deadline - performance.now(), 0);
      await utils.timeoutPromise(Math.min(delay, remaining));
      const nextDeadline = remaining <= delay ? 0 : deadline;
      return await this._sendToQueue(queue, message, settings, currentRetryNumber + 1, nextDeadline);
    }
  }

  _shouldRetry(error, currentRetryNumber) {
    if (error instanceof ProducerError || error instanceof ConnectionClosedError || error.message === ERRORS.TIMEOUT) {
      return false;
    }
    const maxRetries = this._connection.config.producerMaxRetries;
    if (maxRetries < 0) {
      // Retry indefinitely...
      return true;
    }

    return currentRetryNumber < maxRetries;
  }
}

module.exports = Producer;
