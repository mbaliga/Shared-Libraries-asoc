package com.asystemofcells.widgetkit;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class FaceTest {
    @Test public void aLeadingNumberIsTakenApart() {
        assertArrayEquals(new String[] {"6", "unread"}, Face.split("6 unread"));
        assertArrayEquals(new String[] {"1,284", "blocked"}, Face.split("1,284 blocked"));
        assertNull(Face.split("Nothing unread"));
        assertNull(Face.split("4h 20m"));
        assertNull(Face.split("12"));
        assertNull(Face.split(""));
    }

    @Test public void theWholeFaceIsSpoken() {
        assertEquals("Mail. 6 unread. 3 from people. Tue 14:05", new Face().label("Mail").title("6 unread").figure().body("3 from people").asOf("Tue 14:05").spoken());
    }
}
