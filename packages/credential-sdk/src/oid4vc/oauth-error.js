import { Oauth2ServerErrorResponseError } from '@openid4vc/oauth2';

/**
 * The one builder of OAuth rejections. `.errorResponse` is the JSON body, `.status` the status and
 * `.headers` the response headers. A 401 carries `WWW-Authenticate: <scheme> error="<error>"` when the
 * endpoint's `scheme` is given (RFC 6749 §5.2: only where the client authenticated with that scheme).
 *
 * @param {string} error
 * @param {string} [description]
 * @param {object} [options]
 * @param {number} [options.status=400]
 * @param {string} [options.scheme]
 * @param {*} [options.cause]
 */
export function oauthError(error, description, { status = 400, scheme, cause } = {}) {
  const headers = status === 401 && scheme ? { 'WWW-Authenticate': `${scheme} error="${error}"` } : {};
  return Object.assign(
    new Oauth2ServerErrorResponseError({ error, error_description: description }, { status, cause }),
    { headers },
  );
}
