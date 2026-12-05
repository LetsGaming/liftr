package dev.liftr.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class RecordingRulesTest {

    private static final long MAX = RecordingRules.MAX_MS;

    @Test
    public void endsARecordingAfterTheLongestRunThatTheServerTakes() {
        assertEquals(24 * 60 * 60 * 1000L, MAX);
        assertEquals(MAX, RecordingRules.remainingMs(5_000, 5_000));
        assertEquals(1, RecordingRules.remainingMs(5_000, 5_000 + MAX - 1));
        assertEquals(0, RecordingRules.remainingMs(5_000, 5_000 + MAX + 60_000));
    }

    @Test
    public void givesTheRecorderToNoOtherSessionWhileOneRecords() {
        assertTrue(RecordingRules.mayRecord(null, "a"));
        assertTrue(RecordingRules.mayRecord("a", "a"));
        assertFalse(RecordingRules.mayRecord("a", "b"));
    }
}
