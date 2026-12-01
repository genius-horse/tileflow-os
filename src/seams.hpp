#pragma once

#include "tileflow/worker.hpp"

namespace tileflow {

struct SeamComparison {
    std::size_t actual_different = 0, without_halo_different = 0;
    int actual_max_delta = 0, without_halo_max_delta = 0;
    std::string heatmap_png_base64;
};

SeamComparison compare_blur_seams(const Image& source, const Image& actual, const std::vector<Rect>& tiles);

} // namespace tileflow
