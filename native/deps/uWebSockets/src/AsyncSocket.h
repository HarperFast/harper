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

#ifndef UWS_ASYNCSOCKET_H
#define UWS_ASYNCSOCKET_H

/* This class implements async socket memory management strategies */

/* NOTE: Many unsigned/signed conversion warnings could be solved by moving from int length
 * to unsigned length for everything to/from uSockets - this would however remove the opportunity
 * to signal error with -1 (which is how the entire UNIX syscalling is built). */

#include <algorithm>
#include <chrono>
#include <cstring>
#include <iostream>

#include "libusockets.h"

#include "LoopData.h"
#include "AsyncSocketData.h"

namespace uWS {

    enum SendBufferAttribute {
        NEEDS_NOTHING,
        NEEDS_DRAIN,
        NEEDS_UNCORK
    };

    template <bool, bool, typename> struct WebSocketContext;

template <bool SSL>
struct AsyncSocket {
    /* This guy is promiscuous */
    template <bool> friend struct HttpContext;
    template <bool, bool, typename> friend struct WebSocketContext;
    template <bool> friend struct TemplatedApp;
    template <bool, typename> friend struct WebSocketContextData;
    template <typename, typename> friend struct TopicTree;
    template <bool> friend struct HttpResponse;

private:
    /* Helper, do not use directly (todo: move to uSockets or de-crazify) */
    /* Pausing turns off only reading: queued output keeps draining while the application holds the
     * request body back */
    void throttle_helper(int toggle) {
        us_socket_set_reading(SSL, (us_socket_t *) this, !toggle);
    }

protected:
    /* Returns SSL pointer or FD as pointer */
    void *getNativeHandle() {
        return us_socket_get_native_handle(SSL, (us_socket_t *) this);
    }

    /* Get loop data for socket */
    LoopData *getLoopData() {
        return (LoopData *) us_loop_ext(us_socket_context_loop(SSL, us_socket_context(SSL, (us_socket_t *) this)));
    }

    /* Get socket extension */
    AsyncSocketData<SSL> *getAsyncSocketData() {
        return (AsyncSocketData<SSL> *) us_socket_ext(SSL, (us_socket_t *) this);
    }

    /* Socket timeout */
    void timeout(unsigned int seconds) {
        us_socket_timeout(SSL, (us_socket_t *) this, seconds);
    }

    /* An HTTP deadline falls this many 4-second ticks ahead, as us_socket_timeout(10) does */
    static const unsigned int DEADLINE_TICKS = 3;

    /* A timed receive deadline wakes its socket at most this many ticks ahead, and is re-armed from there */
    static const unsigned int RECEIVE_WAKE_TICKS = 15;

    static uint64_t steadyMilliseconds() {
        return (uint64_t) std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
    }

    unsigned char deadlineFromNow() {
        unsigned int now = us_socket_context_timestamp(SSL, us_socket_context(SSL, (us_socket_t *) this));
        return (unsigned char) ((now + DEADLINE_TICKS) % 240);
    }

    void syncDeadlines() {
        AsyncSocketData<SSL> *asyncSocketData = getAsyncSocketData();
        unsigned int now = us_socket_context_timestamp(SSL, us_socket_context(SSL, (us_socket_t *) this));
        unsigned int nearest = 0;
        unsigned int receiveHorizon = asyncSocketData->receiveDue ? RECEIVE_WAKE_TICKS : DEADLINE_TICKS;
        for (auto [due, horizon] : {std::pair<unsigned int, unsigned int>{asyncSocketData->receiveDeadline, receiveHorizon},
                                    std::pair<unsigned int, unsigned int>{asyncSocketData->sendDeadline, DEADLINE_TICKS}}) {
            if (due == AsyncSocketData<SSL>::NO_DEADLINE) {
                continue;
            }
            unsigned int ticks = (due + 240 - now) % 240;
            /* A deadline is never armed for the current tick, so one due now or past is one whose sweep
             * has not reached this socket yet: moving it a tick on could defer it again and again */
            if (!ticks || ticks > horizon) {
                us_socket_timeout_due(SSL, (us_socket_t *) this);
                return;
            }
            if (!nearest || ticks < nearest) {
                nearest = ticks;
            }
        }
        us_socket_timeout(SSL, (us_socket_t *) this, nearest * 4);
    }

    void setReceiveDeadline(bool armed) {
        AsyncSocketData<SSL> *asyncSocketData = getAsyncSocketData();
        if (armed == (asyncSocketData->receiveDeadline != AsyncSocketData<SSL>::NO_DEADLINE)) {
            return;
        }
        asyncSocketData->receiveDeadline = armed ? deadlineFromNow() : AsyncSocketData<SSL>::NO_DEADLINE;
        asyncSocketData->receiveDue = 0;
        syncDeadlines();
    }

    /* Arms the receive deadline to fall at steady-clock millisecond `due`, waking at most
     * RECEIVE_WAKE_TICKS ahead; a wake before `due` re-arms it (HttpContext's timeout handler) */
    void setReceiveDue(uint64_t due) {
        AsyncSocketData<SSL> *asyncSocketData = getAsyncSocketData();
        uint64_t now = steadyMilliseconds();
        uint64_t remaining = due > now ? due - now : 0;
        unsigned int ticks = (unsigned int) std::min<uint64_t>(std::max<uint64_t>((remaining + 3999) / 4000, 1), RECEIVE_WAKE_TICKS);
        unsigned int timestamp = us_socket_context_timestamp(SSL, us_socket_context(SSL, (us_socket_t *) this));
        asyncSocketData->receiveDeadline = (unsigned char) ((timestamp + ticks) % 240);
        asyncSocketData->receiveDue = due;
        syncDeadlines();
    }

    bool sendDeadlineAhead() {
        AsyncSocketData<SSL> *asyncSocketData = getAsyncSocketData();
        if (asyncSocketData->sendDeadline == AsyncSocketData<SSL>::NO_DEADLINE) {
            return false;
        }
        unsigned int now = us_socket_context_timestamp(SSL, us_socket_context(SSL, (us_socket_t *) this));
        unsigned int ticks = (asyncSocketData->sendDeadline + 240 - now) % 240;
        return ticks && ticks <= DEADLINE_TICKS;
    }

    void refreshReceiveDeadline() {
        getAsyncSocketData()->receiveDeadline = deadlineFromNow();
        getAsyncSocketData()->receiveDue = 0;
        syncDeadlines();
    }

    /* A timed send, which HTTP makes, runs the send deadline while the kernel refuses bytes: armed by
     * a short send, moved by one that sends something, stopped by one that sends everything. A retry
     * in the socket's writable handler that sends nothing keeps the deadline the handler found */
    template <bool TIMED>
    int send(const char *data, int length, int msgMore) {
        if constexpr (!TIMED) {
            return us_socket_write(SSL, (us_socket_t *) this, data, length, msgMore);
        } else {
            int failedForGood = 0;
            int written = us_socket_write_checked(SSL, (us_socket_t *) this, data, length, msgMore, &failedForGood);
            AsyncSocketData<SSL> *asyncSocketData = getAsyncSocketData();
            LoopData *loopData = nullptr;
            if (written) {
                loopData = getLoopData();
                if (loopData->writableSocket == this) {
                    loopData->writableSendDeadline = AsyncSocketData<SSL>::NO_DEADLINE;
                }
            }
            if (written == length) {
                if (asyncSocketData->sendDeadline != AsyncSocketData<SSL>::NO_DEADLINE) {
                    asyncSocketData->sendDeadline = AsyncSocketData<SSL>::NO_DEADLINE;
                    syncDeadlines();
                }
                return written;
            }
            if (failedForGood) {
                asyncSocketData->sendFailed = true;
            }
            if (written) {
                unsigned char due = deadlineFromNow();
                if (due != asyncSocketData->sendDeadline) {
                    asyncSocketData->sendDeadline = due;
                    syncDeadlines();
                }
            } else if (asyncSocketData->sendDeadline == AsyncSocketData<SSL>::NO_DEADLINE) {
                loopData = getLoopData();
                bool retried = loopData->writableSocket == this && loopData->writableSendDeadline != AsyncSocketData<SSL>::NO_DEADLINE;
                asyncSocketData->sendDeadline = retried ? loopData->writableSendDeadline : deadlineFromNow();
                syncDeadlines();
            }
            return written;
        }
    }

    /* Shutdown socket without any automatic drainage */
    void shutdown() {
        us_socket_shutdown(SSL, (us_socket_t *) this);
    }

    /* Whether reading is paused, which is also the case when a pause or resume could not change the poll */
    bool isPaused() {
        return !us_socket_is_reading(SSL, (us_socket_t *) this);
    }

    /* Experimental pause */
    us_socket_t *pause() {
        throttle_helper(1);
        return (us_socket_t *) this;
    }

    /* Experimental resume */
    us_socket_t *resume() {
        throttle_helper(0);
        return (us_socket_t *) this;
    }

    /* Immediately close socket */
    us_socket_t *close() {
        return us_socket_close(SSL, (us_socket_t *) this, 0, nullptr);
    }

    void corkUnchecked() {
        /* What if another socket is corked? */
        getLoopData()->corkedSocket = this;
    }

    void uncorkWithoutSending() {
        if (isCorked()) {
            getLoopData()->corkedSocket = nullptr;
        }
    }

    /* Cork this socket. Only one socket may ever be corked per-loop at any given time */
    void cork() {
        /* Extra check for invalid corking of others */
        if (getLoopData()->corkOffset && getLoopData()->corkedSocket != this) {
            std::cerr << "Error: Cork buffer must not be acquired without checking canCork!" << std::endl;
            std::terminate();
        }

        /* What if another socket is corked? */
        getLoopData()->corkedSocket = this;
    }

    /* Returns whether we are corked or not */
    bool isCorked() {
        return getLoopData()->corkedSocket == this;
    }

    /* Returns whether we could cork (it is free) */
    bool canCork() {
        return getLoopData()->corkedSocket == nullptr;
    }

    /* Returns a suitable buffer for temporary assemblation of send data */
    std::pair<char *, SendBufferAttribute> getSendBuffer(size_t size) {
        /* First step is to determine if we already have backpressure or not */
        LoopData *loopData = getLoopData();
        BackPressure &backPressure = getAsyncSocketData()->buffer;
        size_t existingBackpressure = backPressure.length();
        if ((!existingBackpressure) && (isCorked() || canCork()) && (loopData->corkOffset + size < LoopData::CORK_BUFFER_SIZE)) {
            /* Cork automatically if we can */
            if (isCorked()) {
                char *sendBuffer = loopData->corkBuffer + loopData->corkOffset;
                loopData->corkOffset += (unsigned int) size;
                return {sendBuffer, SendBufferAttribute::NEEDS_NOTHING};
            } else {
                cork();
                char *sendBuffer = loopData->corkBuffer + loopData->corkOffset;
                loopData->corkOffset += (unsigned int) size;
                return {sendBuffer, SendBufferAttribute::NEEDS_UNCORK};
            }
        } else {

            /* If we are corked and there is already data in the cork buffer,
            mark how much is ours and reset it */
            unsigned int ourCorkOffset = 0;
            if (isCorked() && loopData->corkOffset) {
                ourCorkOffset = loopData->corkOffset;
                loopData->corkOffset = 0;
            }

            /* Fallback is to use the backpressure as buffer */
            backPressure.resize(ourCorkOffset + existingBackpressure + size);

            /* And copy corkbuffer in front */
            memcpy((char *) backPressure.data() + existingBackpressure, loopData->corkBuffer, ourCorkOffset);

            return {(char *) backPressure.data() + ourCorkOffset + existingBackpressure, SendBufferAttribute::NEEDS_DRAIN};
        }
    }

    /* Returns the user space backpressure. */
    unsigned int getBufferedAmount() {
        /* We return the actual amount of bytes in backbuffer, including pendingRemoval */
        return (unsigned int) getAsyncSocketData()->buffer.totalLength();
    }

    /* Returns the text representation of an IPv4 or IPv6 address */
    std::string_view addressAsText(std::string_view binary) {
        static thread_local char buf[64];
        int ipLength = 0;

        if (!binary.length()) {
            return {};
        }

        unsigned char *b = (unsigned char *) binary.data();

        if (binary.length() == 4) {
            ipLength = snprintf(buf, 64, "%u.%u.%u.%u", b[0], b[1], b[2], b[3]);
        } else {
            ipLength = snprintf(buf, 64, "%02x%02x:%02x%02x:%02x%02x:%02x%02x:%02x%02x:%02x%02x:%02x%02x:%02x%02x",
                b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11],
                b[12], b[13], b[14], b[15]);
        }

        return {buf, (unsigned int) ipLength};
    }

    /* Returns the remote IP address or empty string on failure */
    std::string_view getRemoteAddress() {
#ifdef UWS_REMOTE_ADDRESS_USERSPACE
        AsyncSocketData<SSL> *data = getAsyncSocketData();
        return std::string_view(data->remoteAddress, (unsigned int) data->remoteAddressLength);
#else
        static thread_local char buf[16];
        int ipLength = 16;
        us_socket_remote_address(SSL, (us_socket_t *) this, buf, &ipLength);
        return std::string_view(buf, (unsigned int) ipLength);
#endif
    }

    /* Returns the text representation of IP */
    std::string_view getRemoteAddressAsText() {
        return addressAsText(getRemoteAddress());
    }

    /* Returns the remote port number or -1 on failure */
    unsigned int getRemotePort() {
        int port = us_socket_remote_port(SSL, (us_socket_t *) this);
        return (unsigned int) port;
    }

    /* Write in three levels of prioritization: cork-buffer, syscall, socket-buffer. Always drain if possible.
     * Returns pair of bytes written (anywhere) and whether or not this call resulted in the polling for
     * writable (or we are in a state that implies polling for writable). */
    template <bool TIMED = false>
    std::pair<int, bool> write(const char *src, int length, bool optionally = false, int nextLength = 0) {
        /* Fake success if closed, simple fix to allow uncork of closed socket to succeed */
        if (us_socket_is_closed(SSL, (us_socket_t *) this)) {
            return {length, false};
        }

        LoopData *loopData = getLoopData();
        AsyncSocketData<SSL> *asyncSocketData = getAsyncSocketData();

        /* We are limited if we have a per-socket buffer */
        if (asyncSocketData->buffer.length()) {
            /* Write off as much as we can */
            int written = send<TIMED>(asyncSocketData->buffer.data(), (int) asyncSocketData->buffer.length(), /*nextLength != 0 | */length);

            /* On failure return, otherwise continue down the function */
            if ((unsigned int) written < asyncSocketData->buffer.length()) {

                /* Update buffering (todo: we can do better here if we keep track of what happens to this guy later on) */
                asyncSocketData->buffer.erase((unsigned int) written);

                if (optionally) {
                    /* Thankfully we can exit early here */
                    return {0, true};
                } else {
                    /* This path is horrible and points towards erroneous usage */
                    asyncSocketData->buffer.append(src, (unsigned int) length);

                    return {length, true};
                }
            }

            /* At this point we simply have no buffer and can continue as normal */
            asyncSocketData->buffer.clear();
        }

        if (length) {
            if (loopData->corkedSocket == this) {
                /* We are corked */
                if (LoopData::CORK_BUFFER_SIZE - loopData->corkOffset >= (unsigned int) length) {
                    /* If the entire chunk fits in cork buffer */
                    memcpy(loopData->corkBuffer + loopData->corkOffset, src, (unsigned int) length);
                    loopData->corkOffset += (unsigned int) length;
                    /* Fall through to default return */
                } else {
                    /* Strategy differences between SSL and non-SSL regarding syscall minimizing */
                    if constexpr (false) {
                        /* Cork up as much as we can */
                        unsigned int stripped = LoopData::CORK_BUFFER_SIZE - loopData->corkOffset;
                        memcpy(loopData->corkBuffer + loopData->corkOffset, src, stripped);
                        loopData->corkOffset = LoopData::CORK_BUFFER_SIZE;

                        auto [written, failed] = uncork<TIMED>(src + stripped, length - (int) stripped, optionally);
                        return {written + (int) stripped, failed};
                    }

                    /* For non-SSL we take the penalty of two syscalls */
                    return uncork<TIMED>(src, length, optionally);
                }
            } else {
                /* We are not corked */
                int written = send<TIMED>(src, length, nextLength != 0);

                /* Did we fail? */
                if (written < length) {
                    /* If the write was optional then just bail out */
                    if (optionally) {
                        return {written, true};
                    }

                    /* Fall back to worst possible case (should be very rare for HTTP) */
                    /* At least we can reserve room for next chunk if we know it up front */
                    if (nextLength) {
                        asyncSocketData->buffer.reserve(asyncSocketData->buffer.length() + (size_t) (length - written + nextLength));
                    }

                    /* Buffer this chunk */
                    asyncSocketData->buffer.append(src + written, (size_t) (length - written));

                    /* Return the failure */
                    return {length, true};
                }
                /* Fall through to default return */
            }
        }

        /* Default fall through return */
        return {length, false};
    }

    /* Uncork this socket and flush or buffer any corked and/or passed data. It is essential to remember doing this. */
    /* It does NOT count bytes written from cork buffer (they are already accounted for in the write call responsible for its corking)! */
    template <bool TIMED = false>
    std::pair<int, bool> uncork(const char *src = nullptr, int length = 0, bool optionally = false) {
        LoopData *loopData = getLoopData();

        if (loopData->corkedSocket == this) {
            loopData->corkedSocket = nullptr;

            /* Closing a socket destroys its extension, which buffers what a write could not send */
            if (us_socket_is_closed(SSL, (us_socket_t *) this)) {
                loopData->corkOffset = 0;
                return {0, false};
            }

            if (loopData->corkOffset) {
                /* Corked data is already accounted for via its write call */
                auto [written, failed] = write<TIMED>(loopData->corkBuffer, (int) loopData->corkOffset, false, length);
                loopData->corkOffset = 0;

                if (failed) {
                    /* If corked data fails to flush, and we have more data to write, immediately buffer it here 
                     * since the above call to write excludes src */
                    if (!optionally && src && length) {
                        AsyncSocketData<SSL> *asyncSocketData = getAsyncSocketData();
                        asyncSocketData->buffer.append(src, (size_t) length);

                        /* We wrote to per socket buffer, so report success */
                        return {length, true};
                    }

                    /* We do not need to care for buffering (of the corked data) here, write did that */
                    return {0, true};
                }
            }

            /* We should only return with new writes, not things written to cork already */
            return write<TIMED>(src, length, optionally, 0);
        } else {
            /* We are not even corked! */
            return {0, false};
        }
    }
};

}

#endif // UWS_ASYNCSOCKET_H
