/*
 * Authored by Alex Hultman, 2018-2020.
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

#ifndef UWS_HTTPRESPONSEDATA_H
#define UWS_HTTPRESPONSEDATA_H

/* This data belongs to the HttpResponse */

#include "HttpParser.h"
#include "AsyncSocketData.h"
#include "ProxyParser.h"

#include "MoveOnlyFunction.h"

namespace uWS {

template <bool SSL>
struct HttpResponseData : AsyncSocketData<SSL>, HttpParser {
    template <bool> friend struct HttpResponse;
    template <bool> friend struct HttpContext;

    /* When we are done with a response we mark it like so */
    void markDone() {
        onAborted = nullptr;
        /* Also remove onWritable so that we do not emit when draining behind the scenes. */
        onWritable = nullptr;

        /* We are done with this request */
        state &= ~HttpResponseData<SSL>::HTTP_RESPONSE_PENDING;
        deferring = false;
    }

    /* Caller of onWritable. It is possible onWritable calls markDone so we need to borrow it.
     * It is also possible user code sets a new onWritable while running user registered onWritable. */
    bool callOnWritable(uintmax_t offset) {
        /* 1. Borrow the real callback */
        MoveOnlyFunction<bool(uintmax_t)> borrowedOnWritable = std::move(onWritable);
    
        /* 2. Setup the stack-based detection flag */
        bool placeholderReplaced = false;
    
        struct Sentinel {
            bool *replacedFlag;
            Sentinel(bool *f) : replacedFlag(f) {}

            Sentinel(Sentinel &&other) noexcept : replacedFlag(other.replacedFlag) {
                other.replacedFlag = nullptr; 
            }
            
            ~Sentinel() {
                if (replacedFlag) {
                    *replacedFlag = true;
                }
            }
    
            /* Delete copy to ensure move-only semantics */
            Sentinel(const Sentinel&) = delete;
            Sentinel& operator=(const Sentinel&) = delete;
        };
    
        /* 3. Set placeholder with the captured Sentinel */
        onWritable = [tracker = Sentinel(&placeholderReplaced)](uintmax_t) {
            return true;
        };
    
        /* 4. Run the borrowed callback */
        bool ret = borrowedOnWritable(offset);
    
        /* 
           5. If placeholderReplaced is STILL false, it means the lambda (and its Sentinel) 
           is still sitting inside 'onWritable'. If it's true, the lambda was destroyed 
           to make room for a new one.
        */
        if (!placeholderReplaced) {
            onWritable = std::move(borrowedOnWritable);
        }
    
        return ret;
    }
    /* The remaining length a data handler gets once more when the connection closes before the last
     * chunk of the body */
    static const uint64_t BODY_ABORTED = UINT64_MAX - 1;
private:
    /* Bits of status */
    enum {
        HTTP_STATUS_CALLED = 1, // used
        HTTP_WRITE_CALLED = 2, // used
        HTTP_END_CALLED = 4, // used
        HTTP_RESPONSE_PENDING = 8, // used
        HTTP_CONNECTION_CLOSE = 16, // used
        HTTP_BODY_RECEIVED = 32, // the request's body, if any, has all arrived
        HTTP_DISCARDING = 64, // committed to close: input is read and dropped, and nothing more dispatched
        HTTP_READ_HELD = 128 // the application paused reading a body still arriving: completing the response keeps it paused
    };

    /* Per socket event handlers */
    MoveOnlyFunction<bool(uintmax_t)> onWritable;
    MoveOnlyFunction<void()> onAborted;
    MoveOnlyFunction<void(std::string_view, uint64_t)> inStream; // onData
    /* Outgoing offset */
    uintmax_t offset = 0;

    /* Let's track number of bytes since last timeout reset in data handler */
    unsigned int received_bytes_per_timeout = 0;

    /* Current state (content-length sent, status sent, write called, etc */
    int state = 0;

    /* With timed receive deadlines, steady-clock milliseconds (0 for none): when the next request's first
     * byte arrived, when the dispatched request's budget ends, when an idle connection's keep-alive ends
     * (UINT64_MAX: never), and when the wait for a PROXY header ends */
    uint64_t nextStart = 0;
    uint64_t bodyDue = 0;
    uint64_t idleDue = 0;
    uint64_t proxyDue = 0;

#ifdef UWS_WITH_PROXY
    ProxyParser proxyParser;
#endif

    /* Whether the connection waits in HttpContext's queue to parse its deferred bytes */
    bool replayQueued = false;

    /* The application's value for this connection (HttpResponse::setConnectionData), released through its
     * context's releaseConnectionData when the connection closes or upgrades */
    void *connectionData = nullptr;
};

}

#endif // UWS_HTTPRESPONSEDATA_H
