#pragma once

#include "tileflow/disk.hpp"

namespace tileflow {
inline std::string base64(const Bytes& bytes) {
    constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string result;
    result.reserve((bytes.size() + 2) / 3 * 4);
    for (std::size_t i = 0; i < bytes.size(); i += 3) {
        unsigned bits = static_cast<unsigned>(bytes[i]) << 16;
        if (i + 1 < bytes.size()) bits |= static_cast<unsigned>(bytes[i + 1]) << 8;
        if (i + 2 < bytes.size()) bits |= bytes[i + 2];
        result.push_back(alphabet[bits >> 18]);
        result.push_back(alphabet[(bits >> 12) & 63]);
        result.push_back(i + 1 < bytes.size() ? alphabet[(bits >> 6) & 63] : '=');
        result.push_back(i + 2 < bytes.size() ? alphabet[bits & 63] : '=');
    }
    return result;
}

} // namespace tileflow
