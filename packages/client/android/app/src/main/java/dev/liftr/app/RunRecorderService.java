package dev.liftr.app;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import java.io.File;
import java.io.IOException;
import java.util.function.Consumer;

/**
 * Records GPS fixes into a FixLog while a live run goes on, also with the screen off. A location
 * foreground service may only be started while the app is visible, so it is not restarted after the
 * system kills it: the app then offers to take up the recording again.
 *
 * <p>Everything here runs on the main thread, so a stop cannot race a fix.
 */
public class RunRecorderService extends Service implements LocationListener {

    static final String EXTRA_SESSION = "session";
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_TEXT = "text";
    static final String EXTRA_CHANNEL_NAME = "channelName";
    static final String EXTRA_GPS_OFF_TEXT = "gpsOffText";
    static final String EXTRA_WRITE_FAILED_TEXT = "writeFailedText";

    private static final String TAG = "RunRecorder";
    private static final String CHANNEL_ID = "run_recording";
    private static final int NOTIFICATION_ID = 4201;
    private static final long INTERVAL_MS = 1000;
    /** Only a backstop: the recording ends, and releases the lock, at RecordingRules.MAX_MS. */
    private static final long WAKE_LOCK_TIMEOUT_MS = RecordingRules.MAX_MS + 60_000;

    private static RunRecorderService recording;
    /** Gets null once the recording runs, or the reason why it does not. */
    private static Consumer<Exception> startListener;
    /** Gets "fix" when the log has grown, and "state" when status() would answer differently. */
    private static Consumer<String> eventListener;

    private String session;
    private FixLog log;
    private PowerManager.WakeLock wakeLock;
    private long startedAtMs;
    private boolean writeFailed;
    /** The extras of the last start, with the texts of the notification. */
    private Intent texts;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable timeLimit = () -> {
        stopRecording();
        emit("state");
    };

    static File directory(Context context) {
        // Not part of a device backup: the file holds where a person was.
        return new File(context.getNoBackupFilesDir(), "liverun");
    }

    static void setStartListener(Consumer<Exception> listener) {
        startListener = listener;
    }

    static void setEventListener(Consumer<String> listener) {
        eventListener = listener;
    }

    static boolean hasWriteFailed() {
        return recording != null && recording.writeFailed;
    }

    private static void emit(String event) {
        if (eventListener != null) eventListener.accept(event);
    }

    /** The session that records now, or null. */
    static String recordingSession() {
        return recording == null ? null : recording.session;
    }

    static void stopRecording() {
        // halt() clears the static field.
        RunRecorderService service = recording;
        if (service != null) {
            service.halt();
            service.stopSelf();
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            // First, whatever follows: a service that was started this way must go to the foreground.
            String next = intent.getStringExtra(EXTRA_SESSION);
            boolean mayRecord = RecordingRules.mayRecord(recordingSession(), next);
            // The notification of a running recording keeps its texts.
            if (mayRecord) texts = intent;
            showNotification();
            if (!mayRecord) {
                report(new IllegalStateException("another session records"));
                return START_NOT_STICKY;
            }
            record(next);
            report(null);
        } catch (RuntimeException err) {
            Log.w(TAG, "recording did not start", err);
            halt();
            stopSelf();
            report(err);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        halt();
        super.onDestroy();
    }

    private static void report(Exception err) {
        Consumer<Exception> listener = startListener;
        startListener = null;
        if (listener != null) listener.accept(err);
    }

    private Notification notification(String text) {
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_recording)
            .setContentTitle(texts.getStringExtra(EXTRA_TITLE))
            .setContentText(text)
            .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }

    private void showNotification() {
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL_ID, texts.getStringExtra(EXTRA_CHANNEL_NAME), NotificationManager.IMPORTANCE_LOW)
        );
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION : 0;
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(texts.getStringExtra(EXTRA_TEXT)), type);
    }

    /** Puts the current problem, or its end, into the notification and tells the app. */
    private void reportState() {
        if (recording != this) return;
        boolean gpsOn = getSystemService(LocationManager.class).isProviderEnabled(LocationManager.GPS_PROVIDER);
        String key = writeFailed ? EXTRA_WRITE_FAILED_TEXT : gpsOn ? EXTRA_TEXT : EXTRA_GPS_OFF_TEXT;
        // Without the notification permission Android drops this silently.
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification(texts.getStringExtra(key)));
        emit("state");
    }

    /** The plugin has checked the precise location permission before it started this service. */
    @SuppressLint("MissingPermission")
    private void record(String next) {
        if (recording == this && session.equals(next)) return;
        halt(false);
        log = new FixLog(directory(this), next);
        session = next;
        getSystemService(LocationManager.class)
            .requestLocationUpdates(LocationManager.GPS_PROVIDER, INTERVAL_MS, 0f, this, Looper.getMainLooper());
        wakeLock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "liftr:run-recorder");
        wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
        recording = this;
        writeFailed = false;
        startedAtMs = SystemClock.elapsedRealtime();
        handler.postDelayed(timeLimit, RecordingRules.MAX_MS);
    }

    private void halt() {
        halt(true);
    }

    private void halt(boolean leaveForeground) {
        handler.removeCallbacks(timeLimit);
        getSystemService(LocationManager.class).removeUpdates(this);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        wakeLock = null;
        if (recording == this) recording = null;
        if (leaveForeground) ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
    }

    @Override
    public void onLocationChanged(@NonNull Location location) {
        if (recording != this) return;
        // The handler does not count time during which the device sleeps.
        if (RecordingRules.remainingMs(startedAtMs, SystemClock.elapsedRealtime()) == 0) {
            timeLimit.run();
            return;
        }
        long time = FixLog.fixTimeMs(
            System.currentTimeMillis(),
            SystemClock.elapsedRealtimeNanos(),
            location.getElapsedRealtimeNanos()
        );
        try {
            log.append(
                time,
                location.getLatitude(),
                location.getLongitude(),
                location.hasAltitude() ? location.getAltitude() : null,
                location.hasAccuracy() ? (double) location.getAccuracy() : null
            );
        } catch (IOException err) {
            Log.w(TAG, "a fix was not written", err);
            setWriteFailed(true);
            return;
        }
        setWriteFailed(false);
        emit("fix");
    }

    private void setWriteFailed(boolean failed) {
        if (writeFailed == failed) return;
        writeFailed = failed;
        reportState();
    }

    // Android 10 and older require these three: the interface has no default for them there.
    @Override
    public void onProviderEnabled(@NonNull String provider) {
        reportState();
    }

    @Override
    public void onProviderDisabled(@NonNull String provider) {
        reportState();
    }

    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}
}
