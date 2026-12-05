package dev.liftr.app;

/** The rules of RunRecorderService that need no Android, so that they run in a JVM test. */
final class RecordingRules {

    /** The longest run that the server takes (RUN_LIMITS.durationMaxS). */
    static final long MAX_MS = 24 * 60 * 60 * 1000L;

    private RecordingRules() {}

    static long remainingMs(long startedAtMs, long nowMs) {
        return Math.max(0, MAX_MS - (nowMs - startedAtMs));
    }

    /** A recording is never taken over: it can be the unsaved run of another user. */
    static boolean mayRecord(String recording, String requested) {
        return recording == null || recording.equals(requested);
    }
}
