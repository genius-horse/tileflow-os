#include "seams.hpp"

#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace tileflow {
namespace {

int pixel_delta(const std::uint8_t* left, const std::uint8_t* right) {
    return std::max({std::abs(left[0] - right[0]), std::abs(left[1] - right[1]),
                     std::abs(left[2] - right[2])});
}

std::string base64(const Bytes& bytes) {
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

} // namespace

SeamComparison compare_blur_seams(const Image& source, const Image& actual, const std::vector<Rect>& tiles) {
    if (actual.width != source.width || actual.height != source.height)
        throw std::invalid_argument("stored result and source dimensions differ");
    const auto reference = transform(source, 0, 0, source.width, source.height, "blur");
    SeamComparison result;
    for (std::size_t i = 0; i < reference.rgb.size(); i += 3) {
        const int delta = pixel_delta(actual.rgb.data() + i, reference.rgb.data() + i);
        result.actual_different += delta != 0;
        result.actual_max_delta = std::max(result.actual_max_delta, delta);
    }

    const double scale = std::min({1.0, 880.0 / source.width, 580.0 / source.height});
    const int w = std::max(1L, std::lround(source.width * scale));
    const int h = std::max(1L, std::lround(source.height * scale));
    Bytes maxima(static_cast<std::size_t>(w) * h, 0);
    const auto pixels = reference.rgb.size() / 3;
    std::vector<bool> seen(pixels);
    std::size_t covered = 0;
    // Use the saved rectangles, including partial edge tiles. Holding only one
    // cropped tile at a time avoids a full-frame no-halo reconstruction.
    for (const auto& tile : tiles) {
        const auto naive = transform(crop(source, tile), 0, 0, tile.w, tile.h, "blur");
        for (int y = 0; y < tile.h; ++y) {
            const auto global_y = tile.y + y;
            const auto line = static_cast<std::size_t>(global_y) * source.width + tile.x;
            const auto preview_row = (static_cast<std::uint64_t>(global_y) * h / source.height) * w;
            for (int x = 0; x < tile.w; ++x) {
                const auto index = line + x;
                if (seen[index]) throw std::runtime_error("overlapping saved tile rectangles");
                seen[index] = true;
                ++covered;
                const auto local = static_cast<std::size_t>(y) * tile.w + x;
                const int delta = pixel_delta(naive.rgb.data() + local * 3, reference.rgb.data() + index * 3);
                if (!delta) continue;
                ++result.without_halo_different;
                result.without_halo_max_delta = std::max(result.without_halo_max_delta, delta);
                const auto col = static_cast<std::uint64_t>(tile.x + x) * w / source.width;
                auto& value = maxima[preview_row + col];
                value = std::max(value, static_cast<std::uint8_t>(delta));
            }
        }
    }
    if (covered != pixels) throw std::runtime_error("incomplete saved tile partition");
    Image heat{w, h, Bytes(maxima.size() * 3)};
    for (std::size_t i = 0; i < maxima.size(); ++i) {
        const int value = maxima[i];
        heat.rgb[i * 3] = value ? 20 : 29; // Image uses BGR.
        heat.rgb[i * 3 + 1] = value ? 96 + 159 * value / 255 : 22;
        heat.rgb[i * 3 + 2] = value ? 255 : 16;
    }
    result.heatmap_png_base64 = base64(encode(heat));
    return result;
}

} // namespace tileflow
