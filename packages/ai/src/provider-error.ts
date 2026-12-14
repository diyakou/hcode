import { Option, Schema, SchemaGetter } from "effect"
import {
  AuthenticationError,
  ContentPolicyError,
  InvalidRequestError,
  AIError,
  ProviderErrorEvent,
  ProviderInternalError,
  QuotaExceededError,
  RateLimitError,
  UnknownProviderError,
  type HttpContext,
  type HttpRateLimitDetails,
} from "./schema/index.js"
import { Json } from "./utils/json.js"
import { isRecord } from "./utils/record.js"

const patterns = [
  // Houshiar may forward only its localized plan-context rejection.
  /درخواست شما شامل [\d۰-۹٠-٩,٬]+ توکن است که از محدودیت پلن شما\s*\(?[\d۰-۹٠-٩,٬]+\s*(?:توکن)?\)?\s*بیشتر است/,
  /درخواست شما شامل [\d۰-۹٠-٩,٬]+ توکن است/,
  /از محدودیت (?:پلن|مدل) شما.*?بیشتر است/,
  /لطفاً تاریخچه مکالمه را کوتاه‌تر کنید/,
  /prompt is too long/i,
  /input is too long for (?:the )?(?:requested|selected) model/i,
  // OpenCode Go
  /too large for the model'?s configured input limit/i,
  // Cloudflare Workers AI reports this as HTTP 413.
  /exceeded this model context window limit/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
  /input token count.*exceeds the maximum/i,
  // Amazon Nova on Bedrock reports this as a mid-stream validationException.
  /number of input tokens exceeds maximum length/i,
  /tokens in request more than max tokens allowed/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  // DeepInfra
  /requested input length \d+ exceeds maximum input length/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
  // Novita omits the token counts.
  /input(?: \(\d+ tokens\))? is longer than the model'?s context length/i,
  /exceeds the limit of \d+/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  // Hugging Face Text Generation Inference, e.g. Together
  /`inputs` tokens \+ `max_new_tokens` must be <= \d+/i,
  /context window exceeds limit/i,
  // LiteLLM's ContextWindowExceededError
  /context window exceeded/i,
  /exceeded model token limit/i,
  /context[_ ]length[_ ]exceeded/i,
  /context length is only \d+ tokens/i,
  /input length.*exceeds.*context length/i,
  // Z.ai code 1261 arrives as `Prompt too long`, `Prompt exceeds max length` or `Prompt 超长`.
  /prompt (?:too long|exceeds max length|超长)/i,
  /too large for model with \d+ maximum context length/i,
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
  /model_context_window_exceeded/i,
  /range of input length should be/i,
  /too many tokens/i,
  /token limit exceeded/i,
]

const payloadPatterns = [
  /\b(?:request(?: entity| body)?|payload)(?: is)? too large\b(?! for the model'?s configured input limit)/i,
  /\b(?:request|payload)_too_large\b/i,
  /\bdecoded body exceeds [\d,]+ bytes\b/i,
  /\brequest bodies must be at most [\d.]+\s*(?:bytes?|[kmg]i?b)\b/i,
  /\bmessage size \([\d,]+ bytes\) exceeds [\d.]+\s*mb limit\b/i,
  /\brequest size exceeds the limit of [\d.]+\s*(?:bytes?|[kmg]i?b)\b/i,
  /\bexceeds the body size limit\b/i,
  /\brequest exceeds the maximum (?:size|number of bytes)\b/i,
]

const mediaPatterns = [
  /\btoo much media\b/i,
  /\btoo many (?:images?|pdfs?|documents?|videos?|audios?|media files?|attachments?)\b(?!\s*(?:pages?|tokens?|pixels?|px|bytes?|generation))/i,
  /\b(?:image|pdf|document|video|audio|attachment) count exceeds (?:the )?(?:max(?:imum)?|limit)\b/i,
  /\brequest contains \d+ (?:images?|pdfs?|documents?|videos?|audios?|attachments?),?\s*exceeding (?:the )?(?:max(?:imum)?|limit)\b/i,
  /\bnumber of (?:the )?(?:input )?(?:images?|pdfs?|documents?|videos?|audios?|attachments?)\b(?:\s*\(\d+\))? exceeds? (?:the )?(?:max(?:imum)?|limit)\b/i,
  /\b(?:exceed(?:s|ed|ing) (?:the )?max(?:imum)? (?:allowed )?(?:number|count) of|at most \d+ (?:new )?|a request may include (?:one|\d+) )\s*(?:image|pdf|document|video|audio|attachment)s?\b(?!\s*(?:pages?|pixels?|tokens?|bytes?|[kmg]i?b|generation))/i,
  /\b(?:images?|pdfs?|videos?|audios?|attachments?) exceed(?:s|ed)? the api limit\b/i,
]

const exclusions = [
  /^(throttling error|service unavailable):/i,
  /rate limit/i,
  /too many requests/i,
  // Cohere reports an output limit above the model maximum as "too many tokens"; compaction cannot fix it.
  /max[_ ]tokens must be less than/i,
  // Bedrock phrases throttling as "Too many tokens[, per day], please wait..."; it is a 429 to retry, not overflow.
  /too many tokens(?: per day)?, please wait/i,
]

export const isContextOverflow = (message: string) =>
  !isPayloadTooLarge(message) &&
  !exclusions.some((pattern) => pattern.test(message)) &&
  (patterns.some((pattern) => pattern.test(message)) || /^4(?:00|13)\s*(status code)?\s*\(no body\)/i.test(message))

const isPayloadTooLarge = (message: string) => payloadPatterns.some((pattern) => pattern.test(message))

const CONVERSATION_CONFLICT = /\bconversation_(?:history_conflict|revision_conflict|protocol_mismatch)\b/

export const isContextOverflowFailure = (failure: unknown) =>
  failure instanceof AIError
    ? failure.reason._tag === "InvalidRequest" && failure.reason.classification === "context-overflow"
    : Schema.is(ProviderErrorEvent)(failure) && failure.classification === "context-overflow"

/**
 * Whether a failed call may succeed when sent again: rate limits, provider-side failures, transport failures that did
 * not deliver an accepted write, and unrecognized failures. Callers decide which calls are safe to repeat.
 */
export const isRetryable = (error: AIError) => {
  if (CONVERSATION_CONFLICT.test(error.reason.body ?? "") || CONVERSATION_CONFLICT.test(error.reason.message))
    return false
  if (error.reason._tag === "InvalidRequest" && error.reason.http?.status === 409) return false
  if (
    error.reason._tag === "InvalidRequest" &&
    (error.reason.classification === "media-limit" || error.reason.classification === "payload-too-large")
  )
    return false
  const override = error.reason.http?.headers["x-should-retry"]
  if (override === "true") return true
  if (override === "false") return false
  switch (error.reason._tag) {
    case "RateLimit":
    case "ProviderInternal":
      return true
    // A WebSocket acknowledgment marks delivery accepted before model output may exist.
    // Read failures can still recover; the caller chooses retry versus continuation from durable output.
    case "Transport":
      return (
        error.reason.delivery !== "rejected" &&
        (error.reason.delivery !== "accepted" || error.reason.operation === "read")
      )
    case "InvalidProviderOutput":
      return error.reason.classification === "incomplete-stream"
    // Unrecognized failures retry: classification records affirmative
    // deterministic evidence, and transient failures are exactly the ones
    // that arrive in shapes no classifier anticipates.
    case "UnknownProvider":
      return true
    case "Authentication":
    case "QuotaExceeded":
    case "ContentPolicy":
    case "InvalidRequest":
    case "UnsupportedOperation":
    case "Timeout":
      return false
    default: {
      const exhaustive: never = error.reason
      return exhaustive
    }
  }
}

const decodeJson = Schema.decodeUnknownOption(Json)
// OpenCode Zen reports account caps as typed 429/402 errors that are not throttles.
const QUOTA_CODES = new Set([
  "insufficient_quota",
  "usage_not_included",
  "billing_error",
  "gousagelimiterror",
  "budgetlimiterror",
  "freeusagelimiterror",
  "creditlimitexceeded",
])
// Google reports an invalid API key as HTTP 400 INVALID_ARGUMENT with this `details[].reason`.
// Z.ai's Responses API reports account and plan rejections mid-stream as `permission_denied`.
const AUTH_CODES = new Set(["authentication_error", "permission_error", "permission_denied", "api_key_invalid"])
const SERVER_CODES = new Set([
  "api_error",
  "internal_error",
  "internalserverexception",
  "modelstreamerrorexception",
  "overloaded_error",
  "server_error",
  "server_is_overloaded",
  "slow_down",
  "serviceunavailableexception",
])
// `invalid_request` is the Vercel AI Gateway's code for an upstream request rejection.
const INVALID_REQUEST_CODES = new Set([
  "model_not_found",
  "invalid_prompt",
  "invalid_request",
  "invalid_request_error",
  "validationexception",
])
// Azure OpenAI reports `content_filter` with `innererror.code` ResponsibleAIPolicyViolation.
// OpenRouter tags provider failures with a typed `error_type`; its Responses skin also
// emits `image_content_policy_violation` as the native code. Alibaba Model Studio reports
// moderation rejections as `DataInspectionFailed`. OpenAI Images reports `moderation_blocked`.
const CONTENT_POLICY_CODES = new Set([
  "content_filter",
  "content_moderation",
  "responsibleaipolicyviolation",
  "content_policy_violation",
  "image_content_policy_violation",
  "refusal",
  "datainspectionfailed",
  "moderation_blocked",
])
// OpenCode Zen replaces upstream codes outside its allow-list but keeps the original
// as a `[code]` label at the start of the rewritten message.
const GATEWAY_CODE_LABEL = /^[^:\n]+: \[([A-Za-z0-9_.-]+)\]/
// xAI reports an invalid API key as HTTP 400 with the generic `invalid-argument` code.
const AUTH_TEXT = /incorrect api key provided/i
const RATE_LIMIT_TEXT = /rate increased too quickly|rate[-_\s]?limit|too[_\s]?many[_\s]?requests/i
// Only consulted on 429, where throttles and account caps share a status.
// Z.ai reports balance, plan expiry, plan limits, and plan model access on 429.
// Cerebras reports its per-minute token throttle as `token_quota_exceeded`; that is a rate limit.
const QUOTA_TEXT =
  /insufficient[-_\s]?(?:quota|balance)|(?<!token_)quota[-_\s]?exceeded|budget exceeded|credit[-_\s]?limit|usage limit|limit exhausted|package has expired|plan does not yet include/i
// Policy rejections without a dedicated code, matched against the provider's own
// explanation only. OpenAI reuses `invalid_prompt` for usage-policy rejections while
// Bedrock Mantle reuses it for schema validation; Anthropic reports blocked output
// under `invalid_request_error`. The Vercel AI Gateway drops OpenAI's `moderation_blocked` code.
const CONTENT_POLICY_TEXT =
  /violating our usage policy|blocked by content filtering policy|content[-_\s]?policy|rejected (?:as a result of our|by the) safety system|detected potentially unsafe or sensitive content/i
const SERVER_ERROR_TEXT =
  /\b(?:try again|(?:please |you can )?retry (?:the |this |your )?request|try (?:the |this |your )?request again|(?:currently |temporarily )?at capacity|overloaded|temporarily unavailable|service[-_\s]?unavailable|(?:server|internal)[-_\s]?error|server (?:is )?busy|provider returned (?:an )?error|resource[-_\s]?exhausted|upstream (?:connect|connection|request)|request buffer limit while retrying upstream)\b/i

const Message = Schema.String.check(Schema.isPattern(/\S/))

const messageAt = <Fields extends Schema.Struct.Fields>(
  fields: Fields,
  message: (body: Schema.Struct<Fields>["Type"]) => string,
) =>
  Schema.Struct(fields).pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transform(message),
      encode: SchemaGetter.forbidden(() => "Provider error messages are decode-only"),
    }),
  )

// Common error body layouts that carry a human-readable message, in priority order.
// Provider-specific layouts belong in their protocol.
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      messageAt({ error: Schema.Struct({ message: Message }) }, (body) => body.error.message),
      messageAt({ detail: Schema.Struct({ message: Message }) }, (body) => body.detail.message),
      messageAt(
        { detail: Schema.Struct({ error: Schema.Struct({ message: Message }) }) },
        (body) => body.detail.error.message,
      ),
      messageAt({ error: Message }, (body) => body.error),
      messageAt({ message: Message }, (body) => body.message),
      // AWS services
      messageAt({ Message: Message }, (body) => body.Message),
      // RFC 9457 problem details
      messageAt({ detail: Message }, (body) => body.detail),
      messageAt(
        { errors: Schema.NonEmptyArray(Schema.Struct({ message: Message })) },
        (body) => body.errors[0].message,
      ),
    ]),
  ),
)

export const providerErrorMessage = (body: string) => Option.getOrUndefined(decodeMessage(body))

export interface ProviderFailure {
  readonly message: string
  readonly status?: number | undefined
  // Raw wire payload, scanned for failure signals (codes, overflow phrases)
  // that the summary message does not carry. Not shown to users.
  readonly rawBody?: string | undefined
  // Some SDKs supply parsed error data separately from the original response text.
  readonly data?: unknown
  readonly http?: HttpContext | undefined
  readonly cause?: unknown
  readonly retryAfterMs?: number | undefined
  readonly rateLimit?: HttpRateLimitDetails | undefined
}

// Classification records affirmative evidence about a failure. Deterministic
// failures need positive identification (a 4xx status, quota/auth/policy
// signals); anything unrecognized stays UnknownProvider, which the session
// retry policy treats as retry-eligible because transient failures arrive in
// unpredictable shapes while deterministic rejections almost always carry a
// status or known code.
export function classifyProviderFailure(input: ProviderFailure): AIError["reason"] {
  const details = { message: input.message, body: input.rawBody, http: input.http, cause: input.cause }
  const body = input.rawBody ?? ""
  const codes = [
    ...providerCodes(input.data),
    ...providerCodes(body),
    ...providerCodes(input.message),
    ...(GATEWAY_CODE_LABEL.exec(input.message)?.slice(1) ?? []),
    ...awsErrorType(input.http?.headers["x-amzn-errortype"]),
  ].map((code) => code.toLowerCase())
  // Scan the raw payload too so signals missing from the summary message
  // (e.g. overflow phrases nested in a JSON error body) still classify.
  const text = [input.message, body].filter((value) => value.length > 0).join("\n")
  const clientScoped = input.status === undefined || (input.status >= 400 && input.status < 500)

  // Some gateways preserve the conflict only in the message and omit structured status/body fields.
  if (codes.some((code) => CONVERSATION_CONFLICT.test(code)) || CONVERSATION_CONFLICT.test(text))
    return new InvalidRequestError(details)

  const attachmentStatus =
    input.status === undefined || input.status === 400 || input.status === 413 || input.status === 422 || input.status === 502
  if (attachmentStatus && !codes.includes("throttlingexception") && !RATE_LIMIT_TEXT.test(text)) {
    if (
      codes.some((code) => /^(?:too_many_(?:images|pdfs|documents|videos|audios|attachments|files)|media_limit_exceeded|attachment_limit_exceeded)$/.test(code)) ||
      mediaPatterns.some((pattern) => pattern.test(text))
    )
      return new InvalidRequestError({ ...details, classification: "media-limit" })
    // Gateways sometimes wrap byte caps in context_length_exceeded. A token-only 413 still uses overflow recovery.
    if (codes.includes("request_too_large") || codes.includes("payload_too_large") || isPayloadTooLarge(text))
      return new InvalidRequestError({ ...details, classification: "payload-too-large" })
  }

  const overflowByGateway = [input.data, body, input.message].some(gatewayContextOverflow)
  const isPlanOverflow =
    /درخواست شما شامل [\d۰-۹٠-٩,٬]+ توکن است/.test(text) ||
    /از محدودیت (?:پلن|مدل) شما.*?بیشتر است/.test(text) ||
    /لطفاً تاریخچه مکالمه را کوتاه‌تر کنید/.test(text)

  if (
    clientScoped &&
    (codes.includes("context_length_exceeded") ||
      codes.includes("model_context_window_exceeded") ||
      isPlanOverflow ||
      // 429 bodies are throttles even when their wording matches an overflow phrase, e.g. Cerebras's
      // "too many tokens processed". Text matching stays on for 4xx and mid-stream errors without a status,
      // and explicit gateway context overflows classify unless marked as quota/rate limits.
      ((input.status !== 429 || (overflowByGateway && !QUOTA_TEXT.test(text) && !RATE_LIMIT_TEXT.test(text))) &&
        !codes.includes("throttlingexception") &&
        (isContextOverflow(text) || overflowByGateway)))
  )
    return new InvalidRequestError({ ...details, classification: "context-overflow" })
  if (input.status === 413) return new InvalidRequestError({ ...details, classification: "payload-too-large" })
  if (codes.some((code) => CONTENT_POLICY_CODES.has(code)) || (clientScoped && CONTENT_POLICY_TEXT.test(input.message)))
    return new ContentPolicyError(details)
  if (
    input.status === 402 ||
    codes.some((code) => QUOTA_CODES.has(code)) ||
    (input.status === 429 && QUOTA_TEXT.test(text))
  )
    return new QuotaExceededError({ ...details, retryAfterMs: input.retryAfterMs })
  if (
    input.status === 401 ||
    input.status === 403 ||
    codes.some((code) => AUTH_CODES.has(code)) ||
    (input.status === 400 && AUTH_TEXT.test(text))
  )
    return new AuthenticationError(details)
  if (
    input.status === 429 ||
    codes.some(
      (code) => code.includes("rate_limit") || code === "too_many_requests" || code === "throttlingexception",
    ) ||
    RATE_LIMIT_TEXT.test(text)
  )
    return new RateLimitError({
      ...details,
      retryAfterMs: input.retryAfterMs,
      rateLimit: input.rateLimit,
    })
  if (
    input.status === 409 &&
    codes.some((code) =>
      ["conversation_history_conflict", "conversation_revision_conflict", "conversation_protocol_mismatch"].includes(
        code,
      ),
    )
  )
    return new InvalidRequestError(details)
  if (
    input.status === 408 ||
    input.status === 409 ||
    (input.status !== undefined && input.status >= 500) ||
    // Server codes and phrasing only decide when no HTTP status contradicts them:
    // gateways such as OpenCode Zen substitute `server_error` for codes they do
    // not forward, so a 4xx with a server code is still a rejected request.
    ((input.status === undefined || input.status < 400) &&
      ((!codes.some((code) => INVALID_REQUEST_CODES.has(code)) && SERVER_ERROR_TEXT.test(text)) ||
        codes.some((code) => SERVER_CODES.has(code) || code.includes("exhausted") || code.includes("unavailable"))))
  )
    return new ProviderInternalError({
      ...details,
      retryAfterMs: input.retryAfterMs,
    })
  if (codes.some((code) => INVALID_REQUEST_CODES.has(code))) return new InvalidRequestError(details)
  // Any remaining 4xx is a deterministic rejection of this request.
  if (input.status !== undefined && input.status >= 400 && input.status < 500) return new InvalidRequestError(details)
  return new UnknownProviderError(details)
}

const GatewayContextPayload = Schema.Struct({
  error: Schema.optional(Schema.Struct({ type: Schema.optional(Schema.String) })),
  input_tokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  max_context_tokens: Schema.Int.check(Schema.isGreaterThan(0)),
})

const decodeGatewayContext = Schema.decodeUnknownOption(
  Schema.Union([
    GatewayContextPayload,
    Schema.Struct({
      detail: GatewayContextPayload,
    }),
  ]),
)

// Houshiar uses the same rejection when fewer than 16 tokens remain for a reply or tokens exceed max context.
function gatewayContextOverflow(value: unknown) {
  const decoded = Option.getOrUndefined(
    decodeGatewayContext(typeof value === "string" ? Option.getOrUndefined(decodeJson(value)) : value),
  )
  if (!decoded) return false
  const target = "detail" in decoded ? decoded.detail : decoded
  return target.max_context_tokens - target.input_tokens < 16
}

function providerCodes(value: unknown) {
  const decoded = typeof value === "string" ? Option.getOrUndefined(decodeJson(value)) : value
  if (!isRecord(decoded)) return []
  const error = isRecord(decoded.error) ? decoded.error : undefined
  const detail = isRecord(decoded.detail) ? decoded.detail : undefined
  const nested = detail && isRecord(detail.error) ? detail.error : undefined
  const inner = error && isRecord(error.innererror) ? error.innererror : undefined
  const metadata = error && isRecord(error.metadata) ? error.metadata : undefined
  const response = isRecord(decoded.response) ? decoded.response : undefined
  const responseError = response && isRecord(response.error) ? response.error : undefined
  const exception = isRecord(decoded.exception) ? decoded.exception : undefined
  return [
    decoded.code,
    detail?.code,
    detail?.type,
    nested?.code,
    nested?.type,
    ...awsErrorType(decoded.__type),
    ...awsErrorType(decoded.code),
    decoded.error_type,
    error?.code,
    error?.type,
    error?.status,
    error?.error_type,
    // Google `google.rpc.ErrorInfo` details carry the specific reason.
    ...(Array.isArray(error?.details)
      ? error.details.map((detail) => (isRecord(detail) ? detail.reason : undefined))
      : []),
    inner?.code,
    metadata?.error_type,
    responseError?.code,
    response?.error_type,
    exception?.type,
  ].filter((value): value is string => typeof value === "string")
}

// AWS restJson1 reports the modeled error in `X-Amzn-Errortype`, `__type` or `code`, possibly
// namespaced (`ns#Name`) or suffixed (`Name:uri`). Keep the shape name only.
// https://smithy.io/2.0/aws/protocols/aws-restjson1-protocol.html#operation-error-serialization
function awsErrorType(value: unknown) {
  return typeof value === "string" ? [value.replace(/:.*/s, "").replace(/^[^#]*#/, "")] : []
}
