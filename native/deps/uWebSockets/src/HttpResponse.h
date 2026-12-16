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

#ifndef UWS_HTTPRESPONSE_H
#define UWS_HTTPRESPONSE_H

/* An HttpResponse is the channel on which you send back a response */

#include "AsyncSocket.h"
#include "HttpResponseData.h"
#include "HttpContext.h"
#include "HttpContextData.h"
#include "Utilities.h"

#include "WebSocketExtensions.h"
#include "WebSocketHandshake.h"
#include "WebSocket.h"
#include "WebSocketContextData.h"

#include "MoveOnlyFunction.h"

/* todo: tryWrite is missing currently, only send smaller segments with write */

namespace uWS {

/* Some pre-defined status constants to use with writeStatus */
static const char *HTTP_200_OK = "200 OK";

template <bool SSL>
struct HttpResponse : public AsyncSocket<SSL> {
    /* Solely used for getHttpResponseData() */
    template <bool> friend struct TemplatedApp;
    template <bool> friend struct HttpContext;
    typedef AsyncSocket<SSL> Super;
private:
    HttpResponseData<SSL> *getHttpResponseData() {
        return (HttpResponseData<SSL> *) Super::getAsyncSocketData();
    }

    /* The receive deadline runs while the peer owes bytes we read: the rest of the body, or the next
     * request once this exchange can be reused and its response has left. One already running is kept,
     * so that only received bytes move it */
    void settleReceiveDeadline(bool reading) {
        /* A closing connection keeps the deadline lingerClose armed */
        if (us_socket_is_shut_down(SSL, (us_socket_t *) this)) {
            return;
        }
        if (getHttpContextData()->timedReceive) {
            settleTimedReceiveDeadline();
            return;
        }
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
        bool owed;
        if (!(httpResponseData->state & (HttpResponseData<SSL>::HTTP_RESPONSE_PENDING | HttpResponseData<SSL>::HTTP_READ_HELD)) && Super::isPaused()) {
            /* Only a resume the poll refused leaves a finished exchange unread: the deadline closes it */
            owed = true;
        } else if (httpResponseData->state & HttpResponseData<SSL>::HTTP_DISCARDING) {
            owed = false;
        } else if (!(httpResponseData->state & HttpResponseData<SSL>::HTTP_BODY_RECEIVED)) {
            owed = reading;
        } else {
            owed = !(httpResponseData->state & (HttpResponseData<SSL>::HTTP_RESPONSE_PENDING | HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE))
                && !httpResponseData->buffer.length();
        }
        if (owed && httpResponseData->receiveDeadline == AsyncSocketData<SSL>::NO_DEADLINE) {
            httpResponseData->received_bytes_per_timeout = 0;
        }
        Super::setReceiveDeadline(owed);
    }

    HttpContextData<SSL> *getHttpContextData() {
        return (HttpContextData<SSL> *) us_socket_context_ext(SSL, us_socket_context(SSL, (us_socket_t *) this));
    }

    static const uint64_t PROXY_HEADER_TIMEOUT_MS = 10000;

    /* Timed receive deadlines follow facts that the parser's own events record: when the next request's
     * first byte came (connectionOpened, timedBytesArrived, timedParsed), when the dispatched request's
     * budget ends (timedHeadersComplete), and when the connection fell idle. settleTimedReceiveDeadline
     * derives the deadline from them and the exchange's state, whatever path calls it */
    void timedConnectionOpened() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
        HttpContextData<SSL> *httpContextData = getHttpContextData();
        uint64_t now = Super::steadyMilliseconds();
        httpResponseData->nextStart = now;
        /* With neither header nor request deadline, a PROXY app still bounds the wait for the PROXY header, as
         * Harper's Node server does */
        if (httpContextData->proxyProtocol && !httpContextData->headersTimeout && !httpContextData->requestTimeout) {
            httpResponseData->proxyDue = now + PROXY_HEADER_TIMEOUT_MS;
        }
        settleTimedReceiveDeadline();
    }

    /* Bytes arrived while no request is under way: they begin the next one */
    void timedBytesArrived() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
        if (!httpResponseData->nextStart && (httpResponseData->state & HttpResponseData<SSL>::HTTP_BODY_RECEIVED)) {
            httpResponseData->nextStart = Super::steadyMilliseconds();
            httpResponseData->idleDue = 0;
        }
    }

    /* After a read is parsed: the PROXY header has been decided, or not, and the start of a request the
     * read did not complete is held */
    void timedParsed() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
#ifdef UWS_WITH_PROXY
        if (httpResponseData->proxyDue && httpResponseData->proxyParser.isDecided()) {
            httpResponseData->proxyDue = 0;
        }
#endif
        if (!httpResponseData->nextStart && (httpResponseData->state & HttpResponseData<SSL>::HTTP_BODY_RECEIVED) &&
            httpResponseData->holdsRequestBytes()) {
            httpResponseData->nextStart = Super::steadyMilliseconds();
            httpResponseData->idleDue = 0;
        }
    }

    /* A request's headers are complete and it is dispatched: its whole budget ends requestTimeout after it began */
    void timedHeadersComplete() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
        HttpContextData<SSL> *httpContextData = getHttpContextData();
        uint64_t start = httpResponseData->nextStart ? httpResponseData->nextStart : Super::steadyMilliseconds();
        httpResponseData->bodyDue = httpContextData->requestTimeout ? start + httpContextData->requestTimeout : 0;
        httpResponseData->nextStart = 0;
        httpResponseData->idleDue = 0;
        httpResponseData->proxyDue = 0;
    }

    void settleTimedReceiveDeadline() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
        HttpContextData<SSL> *httpContextData = getHttpContextData();
        int state = httpResponseData->state;
        if (!(state & (HttpResponseData<SSL>::HTTP_RESPONSE_PENDING | HttpResponseData<SSL>::HTTP_READ_HELD)) && Super::isPaused()) {
            /* Only a resume the poll refused leaves a finished exchange unread: the deadline closes it */
            Super::setReceiveDeadline(true);
            return;
        }
        uint64_t due = 0;
        if (state & HttpResponseData<SSL>::HTTP_DISCARDING) {
            due = 0;
        } else if (state && !(state & HttpResponseData<SSL>::HTTP_BODY_RECEIVED)) {
            /* A dispatched request's body is owed, read or not */
            due = httpResponseData->bodyDue;
        } else if ((state & (HttpResponseData<SSL>::HTTP_RESPONSE_PENDING | HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE)) ||
                   httpResponseData->buffer.length() || (Super::isCorked() && Super::getLoopData()->corkOffset)) {
            /* A reply is owed or still leaving (queued, or corked until the uncork that settles again): a next
             * request that has begun, and keep-alive, are timed once it has left */
            httpResponseData->idleDue = 0;
            due = 0;
        } else if (httpResponseData->nextStart) {
            /* The next request has begun: its headers are owed */
            uint64_t start = httpResponseData->nextStart;
            for (uint64_t timeout : {httpContextData->headersTimeout, httpContextData->requestTimeout}) {
                if (timeout && (!due || start + timeout < due)) {
                    due = start + timeout;
                }
            }
            if (httpResponseData->proxyDue && (!due || httpResponseData->proxyDue < due)) {
                due = httpResponseData->proxyDue;
            }
        } else {
            /* The exchange is over and its output has left: the connection is idle */
            if (!httpResponseData->idleDue) {
                httpResponseData->idleDue = httpContextData->keepAliveTimeout ? Super::steadyMilliseconds() + httpContextData->keepAliveTimeout : UINT64_MAX;
            }
            due = httpResponseData->idleDue == UINT64_MAX ? 0 : httpResponseData->idleDue;
        }
        if (!due) {
            if (httpResponseData->receiveDeadline != AsyncSocketData<SSL>::NO_DEADLINE) {
                Super::setReceiveDeadline(false);
            }
        } else if (httpResponseData->receiveDue != due || httpResponseData->receiveDeadline == AsyncSocketData<SSL>::NO_DEADLINE) {
            Super::setReceiveDue(due);
        }
    }

    /* The socket timer woke for a timed receive deadline that has not fallen yet, with no send deadline
     * due: it is re-armed for the rest */
    bool rearmEarlyReceiveWake() {
        AsyncSocketData<SSL> *asyncSocketData = Super::getAsyncSocketData();
        if (!asyncSocketData->receiveDue) {
            return false;
        }
        if (asyncSocketData->sendDeadline != AsyncSocketData<SSL>::NO_DEADLINE && !Super::sendDeadlineAhead()) {
            return false;
        }
        if (Super::steadyMilliseconds() >= asyncSocketData->receiveDue) {
            return false;
        }
        Super::setReceiveDue(asyncSocketData->receiveDue);
        return true;
    }

    /* Once the response is complete, read on, for the rest of the body or the next request, unless the
     * application paused reading the body, which it resumes as it reads. A connection committed to close
     * dispatches nothing more: what still arrives is read and dropped, so that unread input does not turn
     * the close into a reset */
    void responseCompleted() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
        if (httpResponseData->state & HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE) {
            httpResponseData->state |= HttpResponseData<SSL>::HTTP_DISCARDING;
            httpResponseData->state &= ~HttpResponseData<SSL>::HTTP_READ_HELD;
        }
        if (httpResponseData->deferred.length() && !(httpResponseData->state & HttpResponseData<SSL>::HTTP_DISCARDING)) {
            /* A request was deferred behind this response: it is parsed next, and reading resumes after it */
            HttpContext<SSL>::replayDeferred((us_socket_t *) this);
        } else if (!(httpResponseData->state & HttpResponseData<SSL>::HTTP_READ_HELD)) {
            Super::resume();
        }
        settleReceiveDeadline(!Super::isPaused());
    }

    /* Closing at once with input unread would reset the connection and could cost the peer the end of
     * the reply it is still reading (RFC 9112 Section 9.6): send FIN and read on, dropping what arrives,
     * until the peer closes or the receive deadline passes */
    void lingerClose() {
        Super::shutdown();
        Super::resume();
        Super::refreshReceiveDeadline();
    }

    /* Whether a Connection field value lists the close option (RFC 9112 9.6) */
    static bool listsClose(std::string_view value) {
        while (value.length()) {
            size_t comma = value.find(',');
            std::string_view option = value.substr(0, comma);
            value = comma == std::string_view::npos ? std::string_view() : value.substr(comma + 1);
            while (option.length() && (option.front() == ' ' || option.front() == '\t')) {
                option.remove_prefix(1);
            }
            while (option.length() && (option.back() == ' ' || option.back() == '\t')) {
                option.remove_suffix(1);
            }
            if (option.length() == 5) {
                bool close = true;
                for (unsigned int i = 0; close && i < 5; i++) {
                    close = (option[i] | 32) == "close"[i];
                }
                if (close) {
                    return true;
                }
            }
        }
        return false;
    }

    static bool isConnectionField(std::string_view key) {
        if (key.length() != 10) {
            return false;
        }
        for (unsigned int i = 0; i < 10; i++) {
            if ((key[i] | 32) != "connection"[i]) {
                return false;
            }
        }
        return true;
    }

    /* Write an unsigned 32-bit integer in hex */
    void writeUnsignedHex(unsigned int value) {
        /* Buf really only needs to be 8 long but building with
         * -mavx2, GCC still wants to overstep it so made it 16 */
        char buf[16];
        int length = utils::u32toaHex(value, buf);

        /* For now we do this copy */
        Super::template write<true>(buf, length);
    }

    /* Write an unsigned 64-bit integer */
    void writeUnsigned64(uint64_t value) {
        char buf[20];
        int length = utils::u64toa(value, buf);

        /* For now we do this copy */
        Super::template write<true>(buf, length);
    }

    /* Switch to chunked encoding and terminate headers if we have not already.
     * The header/body separator is written here, once. Chunks themselves always
     * include their own trailing CRLF (RFC 9112). */
    void ensureChunkedBodyStarted() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        if (!(httpResponseData->state & HttpResponseData<SSL>::HTTP_WRITE_CALLED)) {
            writeMark();
            writeHeader("Transfer-Encoding", "chunked");
            httpResponseData->state |= HttpResponseData<SSL>::HTTP_WRITE_CALLED;

            /* Start of the body */
            Super::template write<true>("\r\n", 2);
        }
    }

    /* Emit one complete chunk: chunk-size CRLF chunk-data CRLF.
     * Super::write reports failed=true for backpressure even when all bytes
     * were queued, so the trailer must still be written. */
    bool writeChunk(std::string_view data) {
        writeUnsignedHex((unsigned int) data.length());
        Super::template write<true>("\r\n", 2);
        Super::template write<true>(data.data(), (int) data.length());
        return !Super::template write<true>("\r\n", 2).second;
    }

    /* Called only once per request */
    void writeMark() {
        /* Date is always written */
        writeHeader("Date", std::string_view(((LoopData *) us_loop_ext(us_socket_context_loop(SSL, (us_socket_context(SSL, (us_socket_t *) this)))))->date, 29));

        /* You can disable this altogether */
#ifndef UWS_HTTPRESPONSE_NO_WRITEMARK
        if (!Super::getLoopData()->noMark) {
            /* We only expose major version */
            writeHeader("uWebSockets", "20");
        }
#endif
    }

    /* Returns true on success, indicating that it might be feasible to write more data. */
    bool internalEnd(std::string_view data, uintmax_t totalSize, bool optional, bool allowContentLength = true, bool closeConnection = false) {
        /* Write status if not already done */
        writeStatus(HTTP_200_OK);

        /* If no total size given then assume this chunk is everything */
        if (!totalSize) {
            totalSize = data.length();
        }

        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        /* In some cases, such as when refusing huge data we want to close the connection when drained */
        if (closeConnection) {

            /* HTTP 1.1 must send this back unless the client already sent it to us.
             * It is a connection close when either of the two parties say so but the
             * one party must tell the other one so.
             *
             * This check also serves to limit writing the header only once. Once the body has started,
             * the head is sent and the connection closes after the response unannounced. */
            if ((httpResponseData->state & (HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE | HttpResponseData<SSL>::HTTP_WRITE_CALLED)) == 0) {
                writeHeader("Connection", "close");
            }

            httpResponseData->state |= HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE;
        }

        if (httpResponseData->state & HttpResponseData<SSL>::HTTP_WRITE_CALLED) {

            /* We do not have tryWrite-like functionalities, so ignore optional in this path */

            /* Do not allow sending 0 chunk here */
            if (data.length()) {
                /* Ignoring optional for now */
                writeChunk(data);
            }

            /* Terminating 0 chunk */
            Super::template write<true>("0\r\n\r\n", 5);

            httpResponseData->markDone();
            responseCompleted();

            /* We need to check if we should close this socket here now */
            if (!Super::isCorked()) {
                if (httpResponseData->state & HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE) {
                    if ((httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING) == 0) {
                        if (((AsyncSocket<SSL> *) this)->getBufferedAmount() == 0) {
                            lingerClose();
                            return true;
                        }
                    }
                }
            }

            /* tryEnd can never fail when in chunked mode, since we do not have tryWrite (yet), only write */
            return true;
        } else {
            /* Write content-length on first call */
            if (!(httpResponseData->state & HttpResponseData<SSL>::HTTP_END_CALLED)) {
                /* Write mark, this propagates to WebSockets too */
                writeMark();

                /* WebSocket upgrades does not allow content-length */
                if (allowContentLength) {
                    /* Even zero is a valid content-length */
                    Super::template write<true>("Content-Length: ", 16);
                    writeUnsigned64(totalSize);
                    Super::template write<true>("\r\n\r\n", 4);
                } else {
                    Super::template write<true>("\r\n", 2);
                }

                /* Mark end called */
                httpResponseData->state |= HttpResponseData<SSL>::HTTP_END_CALLED;
            }

            /* Even if we supply no new data to write, its failed boolean is useful to know
             * if it failed to drain any prior failed header writes */

            /* Write as much as possible without causing backpressure */
            size_t written = 0;
            bool failed = false;
            while (written < data.length() && !failed) {
                /* uSockets only deals with int sizes, so pass chunks of max signed int size */
                auto writtenFailed = Super::template write<true>(data.data() + written, (int) std::min<size_t>(data.length() - written, INT_MAX), optional);

                written += (size_t) writtenFailed.first;
                failed = writtenFailed.second;
            }

            httpResponseData->offset += written;

            /* Success is when we wrote the entire thing without any failures */
            bool success = written == data.length() && !failed;

            /* Remove onAborted, onWritable function and mark done if we reach the end, or if we were given no data (faked size like in HEAD response) */
            /* I need to figure out if this line should rather be simply httpResponseData->offset == data.length() */
            /* No that can't be right, tryEnd with fake length should not complete the response even if the smaller chunk wrote in one go */
            /* Possibly need  to separate endWithoutBody and tryEnd with fake length into two separate calls with a boolean that explicitly marks isHeadOnly */
            if (httpResponseData->offset == totalSize || !data.length()) {
                httpResponseData->markDone();
                responseCompleted();

                /* We need to check if we should close this socket here now */
                if (!Super::isCorked()) {
                    if (httpResponseData->state & HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE) {
                        if ((httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING) == 0) {
                            if (((AsyncSocket<SSL> *) this)->getBufferedAmount() == 0) {
                                lingerClose();
                            }
                        }
                    }
                }
            }

            return success;
        }
    }

public:
    /* A value the application keeps for this connection: every request on it, and its upgrade request, sees
     * it. One it replaces, and the last one when the connection closes or upgrades, goes to the app's
     * onConnectionDataRelease */
    void *getConnectionData() {
        return getHttpResponseData()->connectionData;
    }

    void setConnectionData(void *connectionData) {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
        void *previous = httpResponseData->connectionData;
        httpResponseData->connectionData = connectionData;
        if (previous && previous != connectionData) {
            getHttpContextData()->releaseConnectionData(previous);
        }
    }

#ifdef UWS_WITH_PROXY
    /* The PROXY protocol header this connection began with, empty if it sent none */
    std::string_view getProxyHeader() {
        return getHttpResponseData()->proxyParser.getHeader();
    }
#endif

    /* Manually upgrade to WebSocket. Typically called in upgrade handler. Immediately calls open handler.
     * NOTE: Will invalidate 'this' as socket might change location in memory. Throw away after use. */
    template <typename UserData>
    void upgrade(UserData &&userData, std::string_view secWebSocketKey, std::string_view secWebSocketProtocol,
            std::string_view secWebSocketExtensions,
            struct us_socket_context_t *webSocketContext) {

        /* A WebSocket reads from the start, so resume a request read the application paused; one that
         * still cannot read is closed rather than left a WebSocket that never reads */
        Super::resume();
        if (Super::isPaused()) {
            Super::close();
            return;
        }

        /* Extract needed parameters from WebSocketContextData */
        WebSocketContextData<SSL, UserData> *webSocketContextData = (WebSocketContextData<SSL, UserData> *) us_socket_context_ext(SSL, webSocketContext);

        /* Note: OpenSSL can be used here to speed this up somewhat */
        char secWebSocketAccept[29] = {};
        WebSocketHandshake::generate(secWebSocketKey.data(), secWebSocketAccept);

        writeStatus("101 Switching Protocols")
            ->writeHeader("Upgrade", "websocket")
            ->writeHeader("Connection", "Upgrade")
            ->writeHeader("Sec-WebSocket-Accept", secWebSocketAccept);

        /* Select first subprotocol if present */
        if (secWebSocketProtocol.length()) {
            writeHeader("Sec-WebSocket-Protocol", secWebSocketProtocol.substr(0, secWebSocketProtocol.find(',')));
        }

        /* Negotiate compression */
        bool perMessageDeflate = false;
        CompressOptions compressOptions = CompressOptions::DISABLED;
        if (secWebSocketExtensions.length() && webSocketContextData->compression != DISABLED) {

            /* Make sure to map SHARED_DECOMPRESSOR to windowBits = 0, not 1  */
            int wantedInflationWindow = 0;
            if ((webSocketContextData->compression & CompressOptions::_DECOMPRESSOR_MASK) != CompressOptions::SHARED_DECOMPRESSOR) {
                wantedInflationWindow = (webSocketContextData->compression & CompressOptions::_DECOMPRESSOR_MASK) >> 8;
            }

            /* Map from selected compressor (this automatically maps SHARED_COMPRESSOR to windowBits 0, not 1) */
            int wantedCompressionWindow = (webSocketContextData->compression & CompressOptions::_COMPRESSOR_MASK) >> 4;

            auto [negCompression, negCompressionWindow, negInflationWindow, negResponse] =
            negotiateCompression(true, wantedCompressionWindow, wantedInflationWindow,
                                        secWebSocketExtensions);

            if (negCompression) {
                perMessageDeflate = true;

                /* Map from negotiated windowBits to compressor and decompressor */
                if (negCompressionWindow == 0) {
                    compressOptions = CompressOptions::SHARED_COMPRESSOR;
                } else {
                    compressOptions = (CompressOptions) ((uint32_t) (negCompressionWindow << 4)
                                                        | (uint32_t) (negCompressionWindow - 7));

                    /* If we are dedicated and have the 3kb then correct any 4kb to 3kb,
                     * (they both share the windowBits = 9) */
                    if ((webSocketContextData->compression & CompressOptions::_COMPRESSOR_MASK) == DEDICATED_COMPRESSOR_3KB) {
                        compressOptions = DEDICATED_COMPRESSOR_3KB;
                    }
                }

                /* Here we modify the above compression with negotiated decompressor */
                if (negInflationWindow == 0) {
                    compressOptions = CompressOptions(compressOptions | CompressOptions::SHARED_DECOMPRESSOR);
                } else {
                    compressOptions = CompressOptions(compressOptions | (negInflationWindow << 8));
                }

                writeHeader("Sec-WebSocket-Extensions", negResponse);
            }
        }

        /* The socket now speaks WebSocket, so ending this response must not close it */
        getHttpResponseData()->state &= ~HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE;
        internalEnd({nullptr, 0}, 0, false, false);

        /* Grab the httpContext from res */
        HttpContext<SSL> *httpContext = (HttpContext<SSL> *) us_socket_context(SSL, (struct us_socket_t *) this);

        /* Move any backpressure out of HttpResponse */
        BackPressure backpressure(std::move(((AsyncSocketData<SSL> *) getHttpResponseData())->buffer));

        /* The connection's value belongs to its HTTP state, which ends here */
        setConnectionData(nullptr);

        /* Destroy HttpResponseData */
        getHttpResponseData()->~HttpResponseData();

        /* Before we adopt and potentially change socket, check if we are corked */
        bool wasCorked = Super::isCorked();
        HttpContextData<SSL> *httpContextData = httpContext->getSocketContextData();
        bool wasParsing = httpContextData->parsingSocket == this;
        LoopData *loopData = Super::getLoopData();
        bool wasWritable = loopData->writableSocket == this;

        /* Adopting a socket invalidates it, do not rely on it directly to carry any data */
        WebSocket<SSL, true, UserData> *webSocket = (WebSocket<SSL, true, UserData> *) us_socket_context_adopt_socket(SSL,
                    (us_socket_context_t *) webSocketContext, (us_socket_t *) this, sizeof(WebSocketData) + sizeof(UserData));

        /* For whatever reason we were corked, update cork to the new socket */
        if (wasCorked) {
            webSocket->AsyncSocket<SSL>::corkUnchecked();
        }

        /* Initialize websocket with any moved backpressure intact */
        webSocket->init(perMessageDeflate, compressOptions, std::move(backpressure));

        /* We should only mark this if inside the parser; if upgrading "async" we cannot set this */
        if (wasParsing) {
            /* We need to tell the Http parser that we changed socket */
            httpContextData->upgradedWebSocket = webSocket;
        }

        /* A writable handler that upgraded its socket returns the WebSocket to the loop */
        if (wasWritable) {
            loopData->writableReplacement = webSocket;
        }

        /* Arm maxLifetime timeout */
        us_socket_long_timeout(SSL, (us_socket_t *) webSocket, webSocketContextData->maxLifetime);

        /* Arm idleTimeout */
        us_socket_timeout(SSL, (us_socket_t *) webSocket, webSocketContextData->idleTimeoutComponents.first);

        /* Move construct the UserData right before calling open handler */
        new (webSocket->getUserData()) UserData(std::move(userData));

        /* Emit open event and start the timeout */
        if (webSocketContextData->openHandler) {
            webSocketContextData->openHandler(webSocket);
        }
    }

    /* Immediately terminate this Http response */
    using Super::close;

    /* See AsyncSocket */
    using Super::getRemoteAddress;
    using Super::getRemoteAddressAsText;
    using Super::getRemotePort;
    using Super::getNativeHandle;

    /* Whether the request's body is still arriving, which the application may go on pausing and resuming
     * after the response completes */
    bool isReceivingBody() {
        int state = getHttpResponseData()->state;
        return state && !(state & HttpResponseData<SSL>::HTTP_BODY_RECEIVED);
    }

    /* Throttle reads; queued output keeps draining */
    HttpResponse *pause() {
        if (us_socket_is_closed(SSL, (us_socket_t *) this)) {
            return this;
        }
        Super::pause();
        if (isReceivingBody()) {
            getHttpResponseData()->state |= HttpResponseData<SSL>::HTTP_READ_HELD;
        }
        /* Nothing is owed while we do not read; a send deadline keeps running */
        settleReceiveDeadline(!Super::isPaused());
        return this;
    }

    HttpResponse *resume() {
        if (us_socket_is_closed(SSL, (us_socket_t *) this)) {
            return this;
        }
        getHttpResponseData()->state &= ~HttpResponseData<SSL>::HTTP_READ_HELD;
        Super::resume();
        /* The rest of the body is owed now, even if the poll refused to resume */
        settleReceiveDeadline(true);
        return this;
    }


    /* Write 100 Continue, can be done any amount of times */
    HttpResponse *writeContinue() {
        Super::template write<true>("HTTP/1.1 100 Continue\r\n\r\n", 25);
        return this;
    }

    /* Write a 103 Early Hints response with these header lines, each ending in CRLF, before the status;
     * returns false once the status has been written */
    bool writeEarlyHints(std::string_view headerLines) {
        if (getHttpResponseData()->state & HttpResponseData<SSL>::HTTP_STATUS_CALLED) {
            return false;
        }
        Super::template write<true>("HTTP/1.1 103 Early Hints\r\n", 26);
        Super::template write<true>(headerLines.data(), (int) headerLines.length());
        Super::template write<true>("\r\n", 2);
        return true;
    }

    /* Write the HTTP status */
    HttpResponse *writeStatus(std::string_view status) {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        /* Do not allow writing more than one status */
        if (httpResponseData->state & HttpResponseData<SSL>::HTTP_STATUS_CALLED) {
            return this;
        }

        /* Update status */
        httpResponseData->state |= HttpResponseData<SSL>::HTTP_STATUS_CALLED;

        Super::template write<true>("HTTP/1.1 ", 9);
        Super::template write<true>(status.data(), (int) status.length());
        Super::template write<true>("\r\n", 2);
        return this;
    }

    /* Write an HTTP header with string value */
    HttpResponse *writeHeader(std::string_view key, std::string_view value) {
        writeStatus(HTTP_200_OK);

        /* A response that says it closes the connection does, and uWS writes no second such field */
        if (isConnectionField(key) && listsClose(value)) {
            getHttpResponseData()->state |= HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE;
        }

        Super::template write<true>(key.data(), (int) key.length());
        Super::template write<true>(": ", 2);
        Super::template write<true>(value.data(), (int) value.length());
        Super::template write<true>("\r\n", 2);
        return this;
    }

    /* Write an HTTP header with unsigned int value */
    HttpResponse *writeHeader(std::string_view key, uint64_t value) {
        writeStatus(HTTP_200_OK);

        Super::template write<true>(key.data(), (int) key.length());
        Super::template write<true>(": ", 2);
        writeUnsigned64(value);
        Super::template write<true>("\r\n", 2);
        return this;
    }

    /* Begin writing the response body. Useful for chunked encodings whose first chunk is not yet known */
    void beginWrite() {
        /* Write status if not already done */
        writeStatus(HTTP_200_OK);

        /* Terminate headers now; later write()/end() emit complete chunks only */
        ensureChunkedBodyStarted();
    }

    /* End without a body (no content-length) or end with a spoofed content-length. */
    void endWithoutBody(std::optional<size_t> reportedContentLength = std::nullopt, bool closeConnection = false) {
        if (reportedContentLength.has_value()) {
            internalEnd({nullptr, 0}, reportedContentLength.value(), false, true, closeConnection);
        } else {
            internalEnd({nullptr, 0}, 0, false, false, closeConnection);
        }
    }

    /* End the response with an optional data chunk */
    void end(std::string_view data = {}, bool closeConnection = false) {
        internalEnd(data, data.length(), false, true, closeConnection);
    }

    /* Try and end the response. Returns [true, true] on success.
     * Returns [ok, hasResponded] */
    std::pair<bool, bool> tryEnd(std::string_view data, uintmax_t totalSize = 0, bool closeConnection = false) {
        bool ok = internalEnd(data, totalSize, true, true, closeConnection);
        if (us_socket_is_closed(SSL, (us_socket_t *) this)) {
            return {ok, true};
        }
        return {ok, hasResponded()};
    }

    /* Write parts of the response in chunking fashion */
    bool write(std::string_view data) {
        writeStatus(HTTP_200_OK);

        /* Do not allow sending 0 chunks, they mark end of response */
        if (!data.length()) {
            /* If you called us, then according to you it was fine to call us so it's fine to still call us */
            return true;
        }

        ensureChunkedBodyStarted();

        /* If we did not fail the write, accept more */
        return writeChunk(data);
    }

    /* Get the current byte write offset for this Http response */
    uintmax_t getWriteOffset() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        return httpResponseData->offset;
    }

    /* Get the remaining body length if set via content-length, UINT64_MAX if transfer-encoding is chunked, or 0 if no body */
    uint64_t maxRemainingBodyLength() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        return httpResponseData->maxRemainingBodyLength();
    }

    /* If you are messing around with sendfile you might want to override the offset. */
    void overrideWriteOffset(uintmax_t offset) {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        httpResponseData->offset = offset;
    }

    /* Checking if we have fully responded and are ready for another request */
    bool hasResponded() {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        return !(httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING);
    }

    /* Corks the response if possible. Leaves already corked socket be. */
    HttpResponse *cork(MoveOnlyFunction<void()> &&handler) {
        if (!Super::isCorked() && Super::canCork()) {
            LoopData *loopData = Super::getLoopData();
            /* Remember our socket context so we can detect a WebSocket upgrade in the
             * handler even when the poll realloc kept our address (see below). */
            struct us_socket_context_t *preCorkContext = us_socket_context(SSL, (struct us_socket_t *) this);
            Super::cork();
            handler();

            /* The only way we could possibly have changed the corked socket during handler call, would be if 
             * the HTTP socket was upgraded to WebSocket and caused a realloc. Because of this we cannot use "this"
             * from here downwards. The corking is done with corkUnchecked() in upgrade. It steals cork. */
            auto *newCorkedSocket = loopData->corkedSocket;

            /* If nobody is corked, it means most probably that large amounts of data has
             * been written and the cork buffer has already been sent off and uncorked.
             * We are done here, if that is the case. */
            if (!newCorkedSocket) {
                return this;
            }

            /* If we are no longer an HTTP socket then uncork and early return the new "this", whose
             * timeout upgrade set. */
            /* The pointer check alone is not enough: us_socket_context_adopt_socket() can
             * realloc the poll in place, leaving the upgraded WebSocket at our old address
             * (this == newCorkedSocket). The socket context always changes on upgrade. */
            if (this != newCorkedSocket ||
                us_socket_context(SSL, (struct us_socket_t *) newCorkedSocket) != preCorkContext) {
                static_cast<Super *>(newCorkedSocket)->uncork();
                return static_cast<HttpResponse *>(newCorkedSocket);
            }

            Super::template uncork<true>();

            /* The handler may have closed the socket, which destroys its extension */
            if (us_socket_is_closed(SSL, (us_socket_t *) this)) {
                return this;
            }

            /* Output still queued holds back the deadline for the next request */
            settleReceiveDeadline(!Super::isPaused());

            /* If we have no backbuffer and we are connection close and we responded fully then close */
            HttpResponseData<SSL> *httpResponseData = getHttpResponseData();
            if (httpResponseData->state & HttpResponseData<SSL>::HTTP_CONNECTION_CLOSE) {
                if ((httpResponseData->state & HttpResponseData<SSL>::HTTP_RESPONSE_PENDING) == 0) {
                    if (((AsyncSocket<SSL> *) this)->getBufferedAmount() == 0) {
                        lingerClose();
                    }
                }
            }
        } else {
            /* We are already corked, or can't cork so let's just call the handler */
            handler();
        }

        return this;
    }

    /* Attach handler for writable HTTP response */
    HttpResponse *onWritable(MoveOnlyFunction<bool(uintmax_t)> &&handler) {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        httpResponseData->onWritable = std::move(handler);
        return this;
    }

    /* Attach handler for aborted HTTP request */
    HttpResponse *onAborted(MoveOnlyFunction<void()> &&handler) {
        HttpResponseData<SSL> *httpResponseData = getHttpResponseData();

        httpResponseData->onAborted = std::move(handler);
        return this;
    }

    /* Attach a read handler for data sent. Will be called with FIN set true if last segment. */
    void onData(MoveOnlyFunction<void(std::string_view, bool)> &&handler) {
        if (handler) {
            onDataV2([handler = std::move(handler)](std::string_view chunk, uint64_t maxRemainingBodyLength) mutable {
                handler(chunk, maxRemainingBodyLength == 0);
            });
        } else {
            onDataV2(nullptr);
        }
    }

    /* Attach a read handler for data sent. Will be called with maxRemainingBodyLength. maxRemainingBodyLength == 0 is the same as isLast. */
    void onDataV2(MoveOnlyFunction<void(std::string_view, uint64_t)> &&handler) {
        HttpResponseData<SSL> *data = getHttpResponseData();
        data->inStream = std::move(handler);

        /* Always reset this counter here */
        data->received_bytes_per_timeout = 0;
    }
};

}

#endif // UWS_HTTPRESPONSE_H
