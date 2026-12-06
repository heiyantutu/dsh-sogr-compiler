/**
 * BPE-calibrated token estimator and KV prefix-cache hit calculator.
 * Zero external dependencies so the plugin runs directly in Node/Cordis.
 */

const TOKEN_PATTERN =
  /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]| ?[A-Za-z_][A-Za-z0-9_]{0,11}| ?[0-9]{1,3}| ?[^\sA-Za-z0-9\u4e00-\u9fff]+|\s+/g;

/**
 * Estimate token count for arbitrary text (ASCII code, prose, and CJK).
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  let count = 0;
  const matches = text.match(TOKEN_PATTERN);
  if (!matches) return Math.ceil(text.length / 4);
  for (const m of matches) {
    if (m.length <= 1) {
      count += 1;
    } else if (/^\s+$/.test(m)) {
      count += Math.ceil(m.length / 4);
    } else if (/^ ?[A-Za-z_]+$/.test(m)) {
      count += m.length > 8 ? 2 : 1;
    } else if (/^ ?[^\sA-Za-z0-9\u4e00-\u9fff]+$/.test(m)) {
      count += Math.ceil(m.length / 2);
    } else {
      count += 1;
    }
  }
  return count;
}

/**
 * Serialize a single message deterministically for token counting & prefix matching.
 * @param {Record<string, any>} msg
 * @returns {string}
 */
export function serializeMessage(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const parts = [msg.role || 'user'];
  if (typeof msg.content === 'string') {
    parts.push(msg.content);
  } else if (msg.content != null) {
    parts.push(JSON.stringify(msg.content));
  }
  if (msg.name) parts.push(String(msg.name));
  if (msg.tool_call_id) parts.push(String(msg.tool_call_id));
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    parts.push(JSON.stringify(msg.tool_calls));
  }
  return parts.join('\n');
}

/**
 * Estimate token count for a single message (including 4-token framing overhead).
 * @param {Record<string, any>} msg
 * @returns {number}
 */
export function estimateMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  return 4 + estimateTokens(serializeMessage(msg));
}

/**
 * Estimate total input tokens for an array of chat messages.
 * @param {Array<Record<string, any>>} messages
 * @returns {number}
 */
export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 3; // reply priming overhead
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

/**
 * Compute exact KV prefix-cache hit tokens between consecutive message lists.
 * Matches how DeepSeek Context Caching works on shared message/token prefixes.
 * @param {Array<Record<string, any>>} prevMessages
 * @param {Array<Record<string, any>>} currMessages
 * @returns {number}
 */
export function computePrefixCacheHit(prevMessages, currMessages) {
  if (!Array.isArray(prevMessages) || !Array.isArray(currMessages)) return 0;
  const minLen = Math.min(prevMessages.length, currMessages.length);
  let hitTokens = 0;

  for (let i = 0; i < minLen; i++) {
    const prevSer = serializeMessage(prevMessages[i]);
    const currSer = serializeMessage(currMessages[i]);
    if (prevSer === currSer) {
      hitTokens += 4 + estimateTokens(currSer);
    } else {
      // Partial character prefix inside the first diverging message
      let p = 0;
      const limit = Math.min(prevSer.length, currSer.length);
      while (p < limit && prevSer[p] === currSer[p]) p++;
      if (p > 0) {
        hitTokens += estimateTokens(currSer.slice(0, p));
      }
      break;
    }
  }
  return hitTokens;
}
