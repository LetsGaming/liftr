package dev.liftr.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.os.Handler;
import android.os.Looper;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import org.json.JSONException;

/**
 * The app's side of RunRecorderService (lib/runRecorder.ts). The "fix" event only says that the log
 * has grown: the app reads the fixes with readAfter, so it loses none while its web view sleeps.
 */
@CapacitorPlugin(name = "RunRecorder")
public class RunRecorderPlugin extends Plugin {

    private final Handler main = new Handler(Looper.getMainLooper());

    @Override
    public void load() {
        RunRecorderService.setEventListener(event -> notifyListeners(event, new JSObject()));
    }

    @Override
    protected void handleOnDestroy() {
        // A recording goes on without the activity.
        RunRecorderService.setEventListener(null);
    }

    @PluginMethod
    public void start(PluginCall call) {
        Context context = getContext();
        String session = call.getString("session");
        if (
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            call.reject("precise location is not allowed", "permission_denied");
            return;
        }
        if (!context.getSystemService(LocationManager.class).isProviderEnabled(LocationManager.GPS_PROVIDER)) {
            call.reject("GPS is off", "gps_disabled");
            return;
        }
        try {
            new FixLog(RunRecorderService.directory(context), session);
        } catch (IllegalArgumentException err) {
            call.reject("the recording file cannot be used", err);
            return;
        }
        Intent intent = new Intent(context, RunRecorderService.class)
            .putExtra(RunRecorderService.EXTRA_SESSION, session)
            .putExtra(RunRecorderService.EXTRA_TITLE, call.getString("title"))
            .putExtra(RunRecorderService.EXTRA_TEXT, call.getString("text"))
            .putExtra(RunRecorderService.EXTRA_CHANNEL_NAME, call.getString("channelName"))
            .putExtra(RunRecorderService.EXTRA_GPS_OFF_TEXT, call.getString("gpsOffText"))
            .putExtra(RunRecorderService.EXTRA_WRITE_FAILED_TEXT, call.getString("writeFailedText"));
        main.post(() -> {
            if (!RecordingRules.mayRecord(RunRecorderService.recordingSession(), session)) {
                call.reject("another session records", "recorder_busy");
                return;
            }
            RunRecorderService.setStartListener(err -> {
                if (err == null) call.resolve();
                else call.reject("recording did not start", err);
            });
            try {
                ContextCompat.startForegroundService(context, intent);
            } catch (RuntimeException err) {
                // Android refuses this while the app is not visible.
                RunRecorderService.setStartListener(null);
                call.reject("recording did not start", err);
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        // Without a session, whatever records stops.
        String session = call.getString("session");
        main.post(() -> {
            if (session == null || session.equals(RunRecorderService.recordingSession())) {
                RunRecorderService.stopRecording();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void status(PluginCall call) {
        main.post(() -> {
            String session = RunRecorderService.recordingSession();
            JSObject result = new JSObject();
            result.put("running", session != null);
            result.put("session", session);
            result.put(
                "gpsEnabled",
                getContext().getSystemService(LocationManager.class).isProviderEnabled(LocationManager.GPS_PROVIDER)
            );
            result.put("writeFailed", RunRecorderService.hasWriteFailed());
            call.resolve(result);
        });
    }

    @PluginMethod
    public void readAfter(PluginCall call) {
        try {
            FixLog log = new FixLog(RunRecorderService.directory(getContext()), call.getString("session"));
            JSArray fixes = new JSArray();
            for (String line : log.linesAfter(call.getData().optLong("id"))) {
                fixes.put(new JSObject(line));
            }
            JSObject result = new JSObject();
            result.put("fixes", fixes);
            call.resolve(result);
        } catch (IOException | JSONException | IllegalArgumentException err) {
            call.reject("the recording cannot be read", err);
        }
    }

    @PluginMethod
    public void clear(PluginCall call) {
        String session = call.getString("session");
        main.post(() -> {
            try {
                if (session != null && session.equals(RunRecorderService.recordingSession())) {
                    RunRecorderService.stopRecording();
                }
                new FixLog(RunRecorderService.directory(getContext()), session).delete();
                call.resolve();
            } catch (IOException | IllegalArgumentException err) {
                call.reject("the recording cannot be removed", err);
            }
        });
    }
}
