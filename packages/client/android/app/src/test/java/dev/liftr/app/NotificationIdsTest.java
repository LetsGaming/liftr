package dev.liftr.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;

import org.junit.Test;

public class NotificationIdsTest {

    @Test
    public void updateNotificationHasItsOwnId() {
        assertNotEquals(RunRecorderService.NOTIFICATION_ID, UpdateState.NOTIFICATION_ID);
        assertEquals(4203, UpdateState.NOTIFICATION_ID);
    }
}
