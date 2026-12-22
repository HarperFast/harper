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

/* This module frames a PROXY protocol v1 or v2 header at the start of a connection. It measures the
 * header and keeps its bytes; decoding them is left to the application. */

#ifndef UWS_PROXY_PARSER_H
#define UWS_PROXY_PARSER_H

#ifdef UWS_WITH_PROXY

#include <algorithm>
#include <memory>
#include <string>
#include <string_view>

namespace uWS {

struct ProxyParser {
    enum Result { NEED_MORE, DONE, INVALID };

private:
    static constexpr char V2_SIGNATURE[12] = {'\r', '\n', '\r', '\n', '\0', '\r', '\n', 'Q', 'U', 'I', 'T', '\n'};
    static constexpr char V1_PREFIX[6] = {'P', 'R', 'O', 'X', 'Y', ' '};
    static constexpr size_t V2_FIXED_LENGTH = 16;
    /* CRLF included; the spec's limit is 107, and Harper's Node decoder accepts 108 */
    static constexpr size_t V1_MAX_LENGTH = 108;

    /* Allocated once the connection's first bytes could still be a header: the bytes held so far, then
     * the header itself */
    std::unique_ptr<std::string> bytes;
    bool decided = false;

    /* Whether the held bytes and then `data` begin as `prefix` does, as far as they reach */
    bool startsAs(std::string_view data, const char *prefix, size_t prefixLength) {
        size_t held = bytes ? bytes->length() : 0;
        for (size_t i = 0; i < prefixLength && i < held + data.length(); i++) {
            if ((i < held ? (*bytes)[i] : data[i - held]) != prefix[i]) {
                return false;
            }
        }
        return true;
    }

public:
    bool isDecided() {
        return decided;
    }

    /* The header this connection began with, empty if it sent none */
    std::string_view getHeader() {
        return decided && bytes ? std::string_view(*bytes) : std::string_view();
    }

    /* Feeds the connection's next bytes until it is decided whether they begin with a header. On DONE,
     * the first `taken` bytes of `data` ended the header, and `replay` holds bytes of earlier reads that
     * turned out to be no header. INVALID: the bytes began as a header but cannot be framed as one */
    Result feed(std::string_view data, size_t &taken, std::string &replay) {
        taken = 0;
        bool v2 = startsAs(data, V2_SIGNATURE, sizeof(V2_SIGNATURE));
        if (!v2 && !startsAs(data, V1_PREFIX, sizeof(V1_PREFIX))) {
            decided = true;
            if (bytes) {
                replay = std::move(*bytes);
                bytes.reset();
            }
            return DONE;
        }
        if (!bytes) {
            bytes = std::make_unique<std::string>();
        }
        /* Takes bytes from data until `length` are held */
        auto fill = [&](size_t length) {
            if (bytes->length() < length) {
                size_t count = std::min(length - bytes->length(), data.length() - taken);
                bytes->append(data.data() + taken, count);
                taken += count;
            }
            return bytes->length() >= length;
        };
        if (v2) {
            if (!fill(V2_FIXED_LENGTH)) {
                return NEED_MORE;
            }
            if (((unsigned char) (*bytes)[12] >> 4) != 2) {
                return INVALID;
            }
            size_t length = V2_FIXED_LENGTH + (((size_t) (unsigned char) (*bytes)[14] << 8) | (unsigned char) (*bytes)[15]);
            if (!fill(length)) {
                return NEED_MORE;
            }
            decided = true;
            return DONE;
        }
        while (taken < data.length()) {
            bytes->push_back(data[taken++]);
            size_t length = bytes->length();
            if (length >= 2 && (*bytes)[length - 2] == '\r' && (*bytes)[length - 1] == '\n') {
                decided = true;
                return DONE;
            }
            if (length == V1_MAX_LENGTH) {
                return INVALID;
            }
        }
        return NEED_MORE;
    }
};

}

#endif

#endif // UWS_PROXY_PARSER_H
