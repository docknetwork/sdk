import { Oauth2ServerErrorResponseError } from '@openid4vc/oauth2';

/**
 * The one builder of OAuth rejections. `.errorResponse` is the JSON body, `.status` the status and
 * `.headers` the response headers. A 401 carries `WWW-Authenticate: <scheme> error="<error>"` when the
 * endpoint's `scheme` is given (RFC 6749 §5.2: only where the client authenticated with that scheme).
 * Without an `error` the body is `{}`, the challenge is the bare `scheme`, and `description` is only in the message.
 *
 * @param {string} [error]
 * @param {string} [description]
 * @param {object} [options]
 * @param {number} [options.status] The library's default is 400.
 * @param {string} [options.scheme]
 * @param {*} [options.cause]
 */
export function oauthError(error, description, { status, scheme, cause } = {}) {
  const challenge = error ? `${scheme} error="${error}"` : scheme;
  const headers = status === 401 && scheme ? { 'WWW-Authenticate': challenge } : {};
  return Object.assign(
    new Oauth2ServerErrorResponseError(error ? { error, error_description: description } : {}, { status, cause, internalMessage: description }),
    { headers },
  );
}
