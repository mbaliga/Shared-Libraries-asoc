package com.asystemofcells.widgetkit;

import android.graphics.Canvas;

/** A drawing that can be made at any size. It is drawn once for light and once for dark, and the launcher picks. */
public interface Art {
    /**
     * Draw on a clear canvas, {@code w} by {@code h} pixels.
     * @param dp pixels in one dp
     */
    void draw(Canvas canvas, int w, int h, float dp, boolean night);

    /** Width divided by height the drawing wants when it sits beside words. 1 is a square. */
    default float aspect() { return 1f; }

    /** False when light and dark look the same, which halves the memory. */
    default boolean differsAtNight() { return true; }
}
