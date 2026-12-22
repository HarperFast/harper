/*
 * Authored by Alex Hultman, 2018-2026.
 * Intellectual property of third-party.

 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at

 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#ifndef UWS_HTTPCONTEXT_H
#define UWS_HTTPCONTEXT_H

/* This class defines the main behavior of HTTP and emits various events */

#include "Loop.h"
#include "HttpContextData.h"
#include "HttpResponseData.h"
#include "AsyncSocket.h"
#include "WebSocketData.h"

#include <string_view>
#include <algorithm>
#include <iostream>
#include "MoveOnlyFunction.h"

namespace uWS {
template<bool> struct HttpResponse;

template <bool SSL>
struct HttpContext {
    template<bool> friend struct TemplatedApp;
    template<bool> friend struct HttpResponse;
private:
    HttpContext() = delete;

    /* Maximum delay allowed until an HTTP connection is terminated due to outstanding request or rejected data (slow loris protection) */
    static const int HTTP_IDLE_TIMEOUT_S = 10;

    /* Minimum allowed receive throughput per second (clients uploading less than 16kB/sec get dropped) */
    static const int HTTP_RECEIVE_THROUGHPUT_BYTES = 16 * 1024;

    /* How much of what follows a request awaiting its response is read ahead */
    static const size_t MAX_DEFERRED_BYTES = 64 * 1024;

    us_loop_t *getLoop() {
        return us_socket_context_loop(SSL, getSocketContext());
    }

    us_socket_context_t *getSocketContext() {
        return (us_socket_context_t *) this;
    }

    static us_socket_context_t *getSocketContext(us_socket_t *s) {
        return (us_socket_context_t *) us_socket_context(SSL, s);
    }

    HttpContextData<SSL> *getSocketContextData() {
        return (HttpContextData<SSL> *) us_socket_context_ext(SSL, getSocketContext());
    }

    static HttpContextData<SSL> *getSocketContextDataS(us_socket_t *s) {
        return (HttpContextData<SSL> *) us_socket_context_ext(SSL, getSocketContext(s));
    }

    /* The data handler, which also parses the bytes of a request deferred behind a response */
    static inline thread_local us_socket_t *(*httpDataHandler)(us_socket_t *, char *, int) = nullptr;

    /* Connections whose response completed with a request deferred behind it: they parse it on the loop's next
     * iteration, outside the call that completed the response */
    static inline thread_local std::vector<us_socket_t *> replayQueue;
    static inline thread_local bool replayScheduled = false;

    static void replayDeferred(us_socket_t *s) {
        HttpResponseData<SSL> *httpResponseData = (HttpResponseData<SSL> *) us_socket_ext(SSL, s);
        if (httpResponseData->replayQueued) {
            return;
        }
        httpResponseData->replayQueued = true;
        replayQueue.push_back(s);
        if (!replayScheduled) {
            replayScheduled = true;
            ((Loop *) us_socket_context_loop(SSL, us_socket_context(SSL, s)))->defer(replayQueued);
        }
    }

    /* A connection that closes while queued leaves a null entry */
    static void replayQueued() {
        replayScheduled = false;
        for (size_t i = 0; i < replayQueue.size(); i++) {
            us_socket_t *s = replayQueue[i];
            if (!s) {
                continue;
            }
            HttpResponseData<SSL> *httpResponseData = (HttpResponseData<SSL> *) us_socket_ext(SSL, s);
            httpResponseData->replayQueued = false;
            std::string data = std::move(httpResponseData->deferred);
            httpResponseData->deferred.clear();
            size_t length = data.length();
            /* The parser fences past the end of what it is given, as a read buffer's padding allows */
            data.resize(length + MINIMUM_HTTP_POST_PADDING);
            /* The deferred request begins now, for its headers and request deadlines */
            httpResponseData->nextStart = 0;
            us_socket_context_t *context = us_socket_context(SSL, s);
            /* An upgrade adopts the socket into another context, possibly at the same address, and destroys
             * this extension */
            if (httpDataHandler(s, data.data(), (int) length) != s || us_socket_is_closed(SSL, s) || us_socket_context(SSL, s) != context) {
                continue;
            }
            /* Read on, unless another request was deferred or the application paused a body */
            if (!httpResponseData->deferred.length() && !(httpResponseData->state & HttpResponseData<SSL>::HTTP_READ_HELD)) {
                ((HttpResponse<SSL> *) s)->resume();
            }
        }
        replayQueue.clear();
    }

    /* Init the HttpContext by registering libusockets event handlers */
    HttpContext<SSL> *init() {
        /* Handle socket connections */
        us_socket_context_on_open(SSL, getSocketContext(), [](us_socket_t *s, int /*is_client*/, char *ip, int ip_length) {
            /* Init socket ext */
            new (us_socket_ext(SSL, s)) HttpResponseData<SSL>;

            /* Any connected socket should timeout until it has a request */
            if (getSocketContextDataS(s)->timedReceive) {
                ((HttpResponse<SSL> *) s)->timedConnectionOpened();
            } else {
                ((AsyncSocket<SSL> *) s)->setReceiveDeadline(true);
            }

#ifdef UWS_REMOTE_ADDRESS_USERSPACE
            /* Copy remote address into per-socket cache for later retrieval */
            AsyncSocketData<SSL> *asyncSocketData = (AsyncSocketData<SSL> *) us_socket_ext(SSL, s);
            if (ip_length > 0 && ip_length <= 16) {
                memcpy(asyncSocketData->remoteAddress, ip, (size_t) ip_length);
                asyncSocketData->remoteAddressLength = ip_length;
            } else {
                asyncSocketData->remoteAddressLength = 0;
            }
#else
            (void) ip;
            (void) ip_length;
#endif

            /* Call filter */
            HttpContextData<SSL> *httpContextData = getSocketContextDataS(s);
            for (auto &f : httpContextData->filterHandlers) {
                f((HttpResponse<SSL> *) s, 1);
            }

            return s;
        });

        /* Handle socket disconnections */
        us_socket_context_on_close(SSL, getSocketContext(), [](us_socket_t *s, int /*code*/, void */*reason*/) {
            /* Get socket ext */
            HttpResponseData<SSL> *httpResponseData = (HttpResponseData<SSL> *) us_socket_ext(SSL, s);

            /* Call filter */
            HttpContextData<SSL> *httpContextData = getSocketContextDataS(s);
            for (auto &f : httpContextData->filterHandlers) {
                f((HttpResponse<SSL> *) s, -1);
            }

            /* Signal broken HTTP request only if we have a pending request */
            if (httpResponseData->onAborted) {
                httpResponseData->onAborted();
            } else if (httpResponseData->inStream && !(httpResponseData->state & HttpResponseData<SSL>::HTTP_BODY_RECEIVED)) {
                /* A body still arriving after its response completed ends with the connection: its data
                 * handler hears so once, as onAborted tells a pending response */
                MoveOnlyFunction<void(std::string_view, uint64_t)> inStream = std::move(httpResponseData->inStream);
                inStream({}, HttpResponseData<SSL>::BODY_ABORTED);
            }

            ((HttpResponse<SSL> *) s)->setConnectionData(nullptr);

            if (httpResponseData->replayQueued) {
                std::replace(replayQueue.begin(), replayQueue.end(), s, (us_socket_t *) nullptr);
            }

            /* Destruct socket ext */
            httpResponseData->~HttpResponseData<SSL>();

            return s;
        });

        /* Handle HTTP data streams */
        httpDataHandler = [](us_socket_t *s, char *data, int length) -> us_socket_t * {

            // total overhead is about 210k down to 180k
            // ~210k req/sec is the original perf with write in data
            // ~200k req/sec is with cork and formatting
            // ~190k req/sec is with http parsing
            // ~180k - 190k req/sec is with varying routing

            HttpContextData<SSL> *httpContextData = getSocketContextDataS(s);

            /* Do not accept any data while in shutdown state */
            if (us_socket_is_shut_down(SSL, (us_socket_t *) s)) {
                return s;
            }

            HttpResponseData<SSL> *httpResponseData = (HttpResponseData<SSL> *) us_socket_ext(SSL, s);

            /* A connection committed to close reads on only to drop what arrives */
            if (httpResponseData->state & HttpResponseData<SSL>::HTTP_DISCARDING) {
                return s;
            }

            if (httpContextData->timedReceive) {
                ((HttpResponse<SSL> *) s)->timedBytesArrived();
            }

            /* Cork this socket */
            ((AsyncSocket<SSL> *) s)->cork();

            /* Mark that we are inside the parser now */
            httpContextData->parsingSocket = s;

            // clients need to know the cursor after http parse, not servers!
            // how far did we read then? we need to know to continue with websocket parsing data? or?

            void *proxyParser = nullptr;
#ifdef UWS_WITH_PROXY
            if (httpContextData->proxyProtocol) {
                proxyParser = &httpResponseData->proxyParser;
            }
#endif

            /* The return value is entirely up to us to interpret. The HttpParser only care for whether the returned value is DIFFERENT or not from passed user */
            auto [err, returnedSocket] = httpResponseData->consumePostPadded(data, (unsigned int) length, s, proxyParser, [httpContextData](void *s, HttpRequest *httpRequest) -> void * {
                /* Reset httpResponse */
                HttpResponseData<SSL> *httpResponseData = (HttpResponseData<SSL> *) us_socket_ext(SSL, (us_socket_t *) s);

                /* A connection committed to close dispatches no further request */
                if (httpResponseData->state & HttpResponseData<SSL>::HTTP_DISCARDING) {
                    return STOPPTR;
                }

                httpResponseData->offset = 0;

                /* The parser defers a request while the one before it awaits its response (HttpParser::deferring),
                 * so requests cannot get mixed up on the connection; close one that would */
                if (httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING) {
                    us_socket_close(SSL, (us_socket_t *) s, 0, nullptr);
                    return nullptr;
                }

                /* Mark pending request and emit it; a request after it waits for its response */
                httpResponseData->state = HttpResponseData<SSL>::HTTP_RESPONSE_PENDING;
                httpResponseData->deferring = true;

                bool asksToClose = httpRequest->isAncient();
                if (!asksToClose && httpRequest->getHeader("connection").data()) {
                    for (auto [key, value] : *httpRequest) {
                        if (key == "connection" && HttpResponse<SSL>::listsClose(value)) {
                            asksToClose = true;
                            break;
                        }
                    }
                }
                if (asksToClose) {
                    httpResponseData->state |= HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE;
                }

                /* The headers have arrived, so the peer owes the body next, if there is one */
                if (!httpResponseData->hasBodyToReceive()) {
                    httpResponseData->state |= HttpResponseData<SSL>::HTTP_BODY_RECEIVED;
                }
                if (httpContextData->timedReceive) {
                    ((HttpResponse<SSL> *) s)->timedHeadersComplete();
                }
                ((HttpResponse<SSL> *) s)->setReceiveDeadline(false);
                ((HttpResponse<SSL> *) s)->settleReceiveDeadline(true);

                /* Select the router based on SNI (only possible for SSL) */
                auto *selectedRouter = &httpContextData->router;
                if constexpr (SSL) {
                    void *domainRouter = us_socket_server_name_userdata(SSL, (struct us_socket_t *) s);
                    if (domainRouter) {
                        selectedRouter = (decltype(selectedRouter)) domainRouter;
                    }
                }

                /* Route the method and URL */
                selectedRouter->getUserData() = {(HttpResponse<SSL> *) s, httpRequest};
                if (!selectedRouter->route(httpRequest->getCaseSensitiveMethod(), httpRequest->getUrl())) {
                    /* We have to force close this socket as we have no handler for it */
                    us_socket_close(SSL, (us_socket_t *) s, 0, nullptr);
                    return nullptr;
                }

                /* First of all we need to check if this socket was deleted due to upgrade */
                if (httpContextData->upgradedWebSocket) {
                    /* We differ between closed and upgraded below */
                    return nullptr;
                }

                /* Was the socket closed? */
                if (us_socket_is_closed(SSL, (struct us_socket_t *) s)) {
                    return nullptr;
                }

                /* We absolutely have to terminate parsing if shutdown */
                if (us_socket_is_shut_down(SSL, (us_socket_t *) s)) {
                    return nullptr;
                }

                /* Returning from a request handler without responding or attaching an onAborted handler is ill-use */
                if (!((HttpResponse<SSL> *) s)->hasResponded() && !httpResponseData->onAborted) {
                    /* Throw exception here? */
                    std::cerr << "Error: Returning from a request handler without responding or attaching an abort handler is forbidden!"
                              << std::endl
                              << "\tMethod: \"" << httpRequest->getCaseSensitiveMethod() << "\"" << std::endl
                              << "\tURL: \"" << httpRequest->getUrl() << "\"" << std::endl;
                    std::terminate();
                }

                /* Continue parsing */
                return s;

            }, [httpContextData, httpResponseData](void *user, std::string_view data, uint64_t maxRemainingBodyLength) -> void * {
                HttpResponse<SSL> *httpResponse = (HttpResponse<SSL> *) user;

                /* A response that completed committed to close drops the rest of the body unread */
                if (httpResponseData->state & HttpResponseData<SSL>::HTTP_DISCARDING) {
                    return STOPPTR;
                }

                if (maxRemainingBodyLength == 0) {
                    /* The body is complete: the deadline that ran for it starts again for the next
                     * request once the response has left */
                    if (!(httpResponseData->state & HttpResponseData<SSL>::HTTP_BODY_RECEIVED)) {
                        httpResponseData->state |= HttpResponseData<SSL>::HTTP_BODY_RECEIVED;
                        httpResponseData->state &= ~HttpResponseData<SSL>::HTTP_READ_HELD;
                        httpResponse->setReceiveDeadline(false);
                        httpResponse->settleReceiveDeadline(true);
                    }
                } else if (httpResponseData->receiveDeadline != AsyncSocketData<SSL>::NO_DEADLINE && !httpContextData->timedReceive) {
                    /* Bytes read while the deadline runs move it once enough (16kb/sec) have arrived;
                     * bytes a paused read still delivers do not count */
                    httpResponseData->received_bytes_per_timeout += (unsigned int) data.length();
                    if (httpResponseData->received_bytes_per_timeout >= HTTP_RECEIVE_THROUGHPUT_BYTES * HTTP_IDLE_TIMEOUT_S) {
                        httpResponse->refreshReceiveDeadline();
                        httpResponseData->received_bytes_per_timeout = 0;
                    }
                }

                /* We always get an empty chunk even if there is no data */
                if (httpResponseData->inStream) {

                    /* We might respond in the handler, so do not change timeout after this */
                    httpResponseData->inStream(data, maxRemainingBodyLength);

                    /* An upgrade from the data handler adopted the socket and destroyed this response */
                    if (httpContextData->upgradedWebSocket) {
                        return nullptr;
                    }

                    /* Was the socket closed? */
                    if (us_socket_is_closed(SSL, (struct us_socket_t *) user)) {
                        return nullptr;
                    }

                    /* We absolutely have to terminate parsing if shutdown */
                    if (us_socket_is_shut_down(SSL, (us_socket_t *) user)) {
                        return nullptr;
                    }

                    /* If we were given the last data chunk, reset data handler to ensure following
                     * requests on the same socket won't trigger any previously registered behavior */
                    if (maxRemainingBodyLength == 0) {
                        httpResponseData->inStream = nullptr;
                    }
                }

                /* A request committed to close is the connection's last: what follows is dropped unread,
                 * also while its response is still to come */
                if (maxRemainingBodyLength == 0 && (httpResponseData->state & HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE)) {
                    httpResponseData->state |= HttpResponseData<SSL>::HTTP_DISCARDING;
                    httpResponse->resume();
                    return STOPPTR;
                }
                return user;
            });

            /* Mark that we are no longer parsing Http */
            httpContextData->parsingSocket = nullptr;

            if (returnedSocket == STOPPTR) {
                returnedSocket = s;
            }

            /* If we got fullptr that means the parser wants us to close the socket from error (same as calling the errorHandler) */
            if (returnedSocket == FULLPTR && err == HTTP_ERROR_PROXY) {
                us_socket_close(SSL, s, 0, nullptr);
                returnedSocket = nullptr;
            } else if (returnedSocket == FULLPTR) {
                /* For errors, we only deliver them "at most once". We don't care if they get halfways delivered or not. */
                us_socket_write(SSL, s, httpErrorResponses[err].data(), (int) httpErrorResponses[err].length(), false);
                us_socket_shutdown(SSL, s);
                /* Close any socket on HTTP errors */
                us_socket_close(SSL, s, 0, nullptr);
                /* This just makes the following code act as if the socket was closed from error inside the parser. */
                returnedSocket = nullptr;
            }

            /* We need to uncork in all cases, except for nullptr (closed socket, or upgraded socket) */
            if (returnedSocket != nullptr) {
                /* Reading on while a request is deferred notices the client leaving; past a bound, the
                 * connection reads no more until the response completes */
                if (httpResponseData->deferred.length() >= MAX_DEFERRED_BYTES) {
                    ((AsyncSocket<SSL> *) s)->pause();
                }
                if (httpContextData->timedReceive) {
                    ((HttpResponse<SSL> *) s)->timedParsed();
                }
                ((AsyncSocket<SSL> *) returnedSocket)->template uncork<true>();

                /* Output still queued holds back the deadline for the next request */
                ((HttpResponse<SSL> *) s)->settleReceiveDeadline(!((AsyncSocket<SSL> *) s)->isPaused());

                /* We need to check if we should close this socket here now */
                if (httpResponseData->state & HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE) {
                    if ((httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING) == 0) {
                        if (((AsyncSocket<SSL> *) s)->getBufferedAmount() == 0) {
                            ((HttpResponse<SSL> *) s)->lingerClose();
                        }
                    }
                }

                return (us_socket_t *) returnedSocket;
            }

            /* If we upgraded, check here (differ between nullptr close and nullptr upgrade) */
            if (httpContextData->upgradedWebSocket) {
                /* This path is only for upgraded websockets */
                AsyncSocket<SSL> *asyncSocket = (AsyncSocket<SSL> *) httpContextData->upgradedWebSocket;

                /* Uncork here as well (note: what if we failed to uncork and we then pub/sub before we even upgraded?) */
                auto [written, failed] = asyncSocket->uncork();

                /* If we succeeded in uncorking, check if we have sent WebSocket FIN (an open handler may
                 * instead have closed the socket, which destroys its extension) */
                if (!failed && !us_socket_is_closed(SSL, (us_socket_t *) asyncSocket)) {
                    WebSocketData *webSocketData = (WebSocketData *) asyncSocket->getAsyncSocketData();
                    if (webSocketData->isShuttingDown) {
                        /* In that case, also send TCP FIN (this is similar to what we have in ws drain handler) */
                        asyncSocket->shutdown();
                    }
                }

                /* Reset upgradedWebSocket before we return */
                httpContextData->upgradedWebSocket = nullptr;

                /* Return the new upgraded websocket */
                return (us_socket_t *) asyncSocket;
            }

            /* It is okay to uncork a closed socket and we need to */
            ((AsyncSocket<SSL> *) s)->uncork();

            /* We cannot return nullptr to the underlying stack in any case */
            return s;
        };
        us_socket_context_on_data(SSL, getSocketContext(), httpDataHandler);

        /* Handle HTTP write out (note: SSL_read may trigger this spuriously, the app need to handle spurious calls) */
        us_socket_context_on_writable(SSL, getSocketContext(), [](us_socket_t *s) {

            AsyncSocket<SSL> *asyncSocket = (AsyncSocket<SSL> *) s;
            HttpResponseData<SSL> *httpResponseData = (HttpResponseData<SSL> *) asyncSocket->getAsyncSocketData();

            /* Queued output leaves first, so that what the response writes next follows it */
            if (httpResponseData->buffer.length() && !httpResponseData->sendFailed) {
                asyncSocket->template write<true>(nullptr, 0, true, 0);
            }

            /* Nothing more can leave, and the poll may go on reporting writable */
            if (httpResponseData->sendFailed) {
                return asyncSocket->close();
            }

            /* Still blocked: the short send kept polling for writable and moved the deadline only if it
             * sent something */
            if (httpResponseData->buffer.length()) {
                return s;
            }

            /* Nothing is queued, so nothing holds the response back */
            unsigned char sendDeadline = httpResponseData->sendDeadline;
            if (sendDeadline != AsyncSocketData<SSL>::NO_DEADLINE) {
                httpResponseData->sendDeadline = AsyncSocketData<SSL>::NO_DEADLINE;
                asyncSocket->syncDeadlines();
            }

            if (httpResponseData->onWritable) {
                /* The callback may retry a tryEnd the kernel took only part of. A retry that sends
                 * nothing keeps the deadline this one had, and an upgrade hands over the WebSocket */
                LoopData *loopData = asyncSocket->getLoopData();
                struct Dispatch {
                    LoopData *loopData;
                    void *socket, *replacement;
                    unsigned char sendDeadline;
                    ~Dispatch() {
                        loopData->writableSocket = socket;
                        loopData->writableReplacement = replacement;
                        loopData->writableSendDeadline = sendDeadline;
                    }
                } dispatch = {loopData, loopData->writableSocket, loopData->writableReplacement, loopData->writableSendDeadline};
                loopData->writableSocket = s;
                loopData->writableReplacement = nullptr;
                loopData->writableSendDeadline = sendDeadline;

                /* The callback's result says nothing the socket's own state does not */
                httpResponseData->callOnWritable(httpResponseData->offset);

                if (loopData->writableReplacement) {
                    return (us_socket_t *) loopData->writableReplacement;
                }
                if (us_socket_is_closed(SSL, s)) {
                    return s;
                }
                if (httpResponseData->sendFailed) {
                    return asyncSocket->close();
                }

                /* The dispatch keeps polling after any short write the callback made, even one a later
                 * send completed: only output still queued here is worth another writable event */
                if (!httpResponseData->buffer.length() && httpResponseData->sendDeadline == AsyncSocketData<SSL>::NO_DEADLINE) {
                    us_socket_stop_polling_writable(SSL, s);
                }
                return s;
            }

            /* Should we close this connection after a response - and is this response really done? */
            if (httpResponseData->state & HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE) {
                if ((httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING) == 0) {
                    ((HttpResponse<SSL> *) s)->lingerClose();
                    return s;
                }
            }

            /* With the response gone, a reusable connection waits for the next request */
            ((HttpResponse<SSL> *) s)->settleReceiveDeadline(!asyncSocket->isPaused());

            return s;
        });

        us_socket_context_on_end(SSL, getSocketContext(), [](us_socket_t *s) {

            /* A finished response still leaving goes out first: closing now would drop what the peer is
             * still reading. Once it has left, the connection closes as after Connection: close. Nothing
             * more can arrive, so only the send deadline bounds the wait */
            HttpResponseData<SSL> *httpResponseData = (HttpResponseData<SSL> *) us_socket_ext(SSL, s);
            if (!(httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING) && httpResponseData->buffer.length()) {
                httpResponseData->state |= HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE | HttpResponseData<SSL>::HTTP_DISCARDING;
                ((HttpResponse<SSL> *) s)->setReceiveDeadline(false);
                return s;
            }

            AsyncSocket<SSL> *asyncSocket = (AsyncSocket<SSL> *) s;
            return asyncSocket->close();

        });

        us_socket_context_on_timeout(SSL, getSocketContext(), [](us_socket_t *s) {

            /* An upload that stopped does not cut off a finished reply still leaving and making progress:
             * the reply leaves, bounded by the send deadline, and the connection then closes as after
             * Connection: close */
            HttpResponseData<SSL> *httpResponseData = (HttpResponseData<SSL> *) us_socket_ext(SSL, s);
            if (((HttpResponse<SSL> *) s)->rearmEarlyReceiveWake()) {
                return s;
            }
            if (!(httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING) && httpResponseData->buffer.length() &&
                ((HttpResponse<SSL> *) s)->sendDeadlineAhead()) {
                httpResponseData->state |= HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE | HttpResponseData<SSL>::HTTP_DISCARDING;
                ((HttpResponse<SSL> *) s)->setReceiveDeadline(false);
                return s;
            }

            AsyncSocket<SSL> *asyncSocket = (AsyncSocket<SSL> *) s;
            return asyncSocket->close();

        });

        return this;
    }

public:
    /* Construct a new HttpContext using specified loop */
    static HttpContext *create(Loop *loop, us_socket_context_options_t options = {}) {
        HttpContext *httpContext;

        httpContext = (HttpContext *) us_create_socket_context(SSL, (us_loop_t *) loop, sizeof(HttpContextData<SSL>), options);

        if (!httpContext) {
            return nullptr;
        }

        /* Init socket context data */
        new ((HttpContextData<SSL> *) us_socket_context_ext(SSL, (us_socket_context_t *) httpContext)) HttpContextData<SSL>();
        return httpContext->init();
    }

    /* Destruct the HttpContext, it does not follow RAII */
    void free() {
        /* Destruct socket context data */
        HttpContextData<SSL> *httpContextData = getSocketContextData();
        httpContextData->~HttpContextData<SSL>();

        /* Free the socket context in whole */
        us_socket_context_free(SSL, getSocketContext());
    }

    void filter(MoveOnlyFunction<void(HttpResponse<SSL> *, int)> &&filterHandler) {
        getSocketContextData()->filterHandlers.emplace_back(std::move(filterHandler));
    }

    /* Register an HTTP route handler acording to URL pattern */
    void onHttp(std::string method, std::string pattern, MoveOnlyFunction<void(HttpResponse<SSL> *, HttpRequest *)> &&handler, bool upgrade = false) {
        HttpContextData<SSL> *httpContextData = getSocketContextData();

        /* Todo: This is ugly, fix */
        std::vector<std::string> methods;
        if (method == "*") {
            methods = {"*"};
        } else {
            methods = {method};
        }

        uint32_t priority = method == "*" ? httpContextData->currentRouter->LOW_PRIORITY : (upgrade ? httpContextData->currentRouter->HIGH_PRIORITY : httpContextData->currentRouter->MEDIUM_PRIORITY);

        /* If we are passed nullptr then remove this */
        if (!handler) {
            httpContextData->currentRouter->remove(methods[0], pattern, priority);
            return;
        }

        /* Record this route's parameter offsets */
        std::map<std::string, unsigned short, std::less<>> parameterOffsets;
        unsigned short offset = 0;
        for (unsigned int i = 0; i < pattern.length(); i++) {
            if (pattern[i] == ':') {
                i++;
                unsigned int start = i;
                while (i < pattern.length() && pattern[i] != '/') {
                    i++;
                }
                parameterOffsets[std::string(pattern.data() + start, i - start)] = offset;
                //std::cout << "<" << std::string(pattern.data() + start, i - start) << "> is offset " << offset;
                offset++;
            }
        }

        httpContextData->currentRouter->add(methods, pattern, [handler = std::move(handler), parameterOffsets = std::move(parameterOffsets)](auto *r) mutable {
            auto user = r->getUserData();
            user.httpRequest->setYield(false);
            user.httpRequest->setParameters(r->getParameters());
            user.httpRequest->setParameterOffsets(&parameterOffsets);

            /* Middleware? Automatically respond to expectations */
            std::string_view expect = user.httpRequest->getHeader("expect");
            if (expect.length() && expect == "100-continue") {
                user.httpResponse->writeContinue();
            }

            handler(user.httpResponse, user.httpRequest);

            /* If any handler yielded, the router will keep looking for a suitable handler. */
            if (user.httpRequest->getYield()) {
                return false;
            }
            return true;
        }, priority);
    }

    /* Listen to port using this HttpContext */
    us_listen_socket_t *listen(const char *host, int port, int options) {
        return us_socket_context_listen(SSL, getSocketContext(), host, port, options, sizeof(HttpResponseData<SSL>));
    }

    /* Listen to unix domain socket using this HttpContext */
    us_listen_socket_t *listen(const char *path, int options) {
        return us_socket_context_listen_unix(SSL, getSocketContext(), path, options, sizeof(HttpResponseData<SSL>));
    }

    void onPreOpen(LIBUS_SOCKET_DESCRIPTOR (*handler)(struct us_socket_context_t *, LIBUS_SOCKET_DESCRIPTOR, char *, int)) {
        us_socket_context_on_pre_open(SSL, getSocketContext(), handler);
    }

    /* Adopt an externally accepted socket into this HttpContext */
    us_socket_t *adoptAcceptedSocket(LIBUS_SOCKET_DESCRIPTOR accepted_fd, char *ip, int ip_length) {
        return us_adopt_accepted_socket(SSL, getSocketContext(), accepted_fd, sizeof(HttpResponseData<SSL>), ip, ip_length);
    }
};

}

#endif // UWS_HTTPCONTEXT_H
