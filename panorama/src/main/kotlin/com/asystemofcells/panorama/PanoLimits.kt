package com.asystemofcells.panorama

/** The longest side a panorama is rendered at. Matches Fotoz's photo editor. */
const val MAX_EXPORT_EDGE = 8192

/** The most pixels a panorama is rendered at. */
const val MAX_EXPORT_PIXELS = 64_000_000L

/** The out-of-memory ladder stops once the long side is at or under this. */
const val MIN_LADDER_EDGE = 1536
