package dev.liftr.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class FixLogTest {

    private static final String SESSION = "0f6c2a1e-1111-2222-3333-444455556666";

    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    private File directory;

    @Before
    public void createDirectory() throws IOException {
        directory = new File(folder.getRoot(), "liverun");
    }

    @Test
    public void writesEachFixWithAnIncreasingId() throws IOException {
        FixLog log = new FixLog(directory, SESSION);

        log.append(1000, 52.5, 13.25, 34.5, 4.0);
        log.append(2000, 52.5001, 13.25, null, null);

        assertArrayEquals(
            new String[] {
                "{\"id\":1,\"t\":1000,\"lat\":52.5,\"lon\":13.25,\"ele\":34.5,\"accuracy\":4.0}",
                "{\"id\":2,\"t\":2000,\"lat\":52.5001,\"lon\":13.25,\"ele\":null,\"accuracy\":null}",
            },
            log.linesAfter(0).toArray()
        );
    }

    @Test
    public void readsOnlyTheFixesAfterAnId() throws IOException {
        FixLog log = new FixLog(directory, SESSION);
        for (int i = 0; i < 12; i++) log.append(i, 1, 2, null, null);

        List<String> lines = log.linesAfter(10);

        assertEquals(2, lines.size());
        assertTrue(lines.get(0).startsWith("{\"id\":11,"));
    }

    @Test
    public void goesOnWithTheIdsAfterARestart() throws IOException {
        new FixLog(directory, SESSION).append(1000, 1, 2, null, null);

        FixLog reopened = new FixLog(directory, SESSION);
        reopened.append(2000, 1, 2, null, null);

        assertTrue(reopened.linesAfter(1).get(0).startsWith("{\"id\":2,\"t\":2000,"));
    }

    @Test
    public void skipsALineThatWasCutOffAndStartsANewOne() throws IOException {
        new FixLog(directory, SESSION).append(1000, 1, 2, null, null);
        try (FileOutputStream out = new FileOutputStream(new File(directory, SESSION + ".jsonl"), true)) {
            out.write("{\"id\":2,\"t\":20".getBytes(StandardCharsets.UTF_8));
        }

        FixLog reopened = new FixLog(directory, SESSION);
        assertEquals(1, reopened.linesAfter(0).size());
        reopened.append(3000, 1, 2, null, null);

        List<String> lines = reopened.linesAfter(0);
        assertEquals(2, lines.size());
        assertTrue(lines.get(1).startsWith("{\"id\":2,\"t\":3000,"));
    }

    @Test
    public void dropsAPositionThatIsNoNumber() throws IOException {
        FixLog log = new FixLog(directory, SESSION);

        log.append(1000, Double.NaN, 2, null, null);
        log.append(2000, 1, 2, Double.POSITIVE_INFINITY, Double.NaN);

        assertArrayEquals(
            new String[] { "{\"id\":1,\"t\":2000,\"lat\":1.0,\"lon\":2.0,\"ele\":null,\"accuracy\":null}" },
            log.linesAfter(0).toArray()
        );
    }

    @Test
    public void isEmptyAfterDelete() throws IOException {
        FixLog log = new FixLog(directory, SESSION);
        log.append(1000, 1, 2, null, null);

        log.delete();

        assertTrue(log.linesAfter(0).isEmpty());
        assertFalse(new File(directory, SESSION + ".jsonl").exists());
    }

    @Test
    public void refusesASessionThatCouldLeaveTheDirectory() {
        assertThrows(IllegalArgumentException.class, () -> new FixLog(directory, "../../shared_prefs/x"));
        assertThrows(IllegalArgumentException.class, () -> new FixLog(directory, null));
    }

    @Test
    public void datesAFixOnTheDeviceClock() {
        // The fix is 3 s old on the clock that never jumps.
        assertEquals(997_000, FixLog.fixTimeMs(1_000_000, 10_000_000_000L, 7_000_000_000L));
    }
}
