'use strict';

const { authentication } = require('#src/security/auth');
const { Headers, SessionHeaders } = require('#src/server/serverHelpers/Headers');

/** The answer of the authentication middleware as a server sends it: with the headers of the request's session. */
module.exports.authentication = async function (request, nextHandler) {
	request._sessionHeaders = new SessionHeaders(request);
	const response = await authentication(request, nextHandler);
	const headers = new Headers(response.headers);
	for (const [name, value] of request._sessionHeaders.take() ?? []) headers.append(name, value);
	return { ...response, headers };
};
