package com.asystemofcells.reading

/** A rectangle on a page, as shares of its width and height from the top left, so it holds at any scan size. */
data class Box(val left: Float, val top: Float, val right: Float, val bottom: Float) {
    init {
        require(left <= right && top <= bottom) { "box $left,$top,$right,$bottom is inside out" }
    }

    val midX: Float get() = (left + right) / 2
    val midY: Float get() = (top + bottom) / 2

    fun holds(x: Float, y: Float): Boolean = x in left..right && y in top..bottom
}

/** One word as a reader found it. [confidence] is the reader's own figure from 0 to 1, or null when it gives none. */
data class Word(val text: String, val box: Box, val confidence: Double? = null)

/** Words that read as one line, in reading order. */
data class Line(val words: List<Word>) {
    init {
        require(words.isNotEmpty()) { "a line needs a word" }
    }

    val text: String get() = words.joinToString(" ") { it.text }
    val box: Box get() = Box(words.minOf { it.box.left }, words.minOf { it.box.top }, words.maxOf { it.box.right }, words.maxOf { it.box.bottom })
}

/** One page, numbered from 1. */
data class Page(val number: Int, val lines: List<Line>)

/** Everything read from one document. */
data class Reading(val document: String, val pages: List<Page>)

/**
 * What a host plugs in: something that finds the words on a page, such as a text recogniser for a photo or a PDF's own
 * text. [S] is whatever the host reads from. This module brings no reader, so no app inherits one that reports usage.
 */
fun interface PageReader<in S> {
    fun read(source: S, pageNumber: Int): Page
}

/** Puts loose words into lines, for readers that give words only. */
object Lines {
    /** Words whose middles are within half a word's height share a line. */
    fun of(words: List<Word>): List<Line> {
        val rows = mutableListOf<MutableList<Word>>()
        words.sortedBy { it.box.midY }.forEach { word ->
            val row = rows.lastOrNull()?.takeIf { row ->
                val height = row.map { it.box.bottom - it.box.top }.average()
                word.box.midY - row.map { it.box.midY }.average() <= height / 2
            }
            if (row != null) row += word else rows += mutableListOf(word)
        }
        return rows.map { row -> Line(row.sortedBy { it.box.left }) }
    }
}
