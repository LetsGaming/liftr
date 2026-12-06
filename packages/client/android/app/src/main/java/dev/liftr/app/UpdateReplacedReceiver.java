package dev.liftr.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;
import androidx.core.app.NotificationCompat;

/**
 * Runs when a new version of the app was installed over this one. Only an install that the app
 * itself asked for (an update started from the update sheet in the last half hour) counts. Android 10
 * and newer usually refuse an activity start from the background, which cannot be seen from here, so
 * the receiver always posts a "Liftr updated" notification as well; MainActivity removes it when the
 * app starts.
 */
public class UpdateReplacedReceiver extends BroadcastReceiver {

    private static final String TAG = "LiftrUpdate";
    private static final String CHANNEL_ID = "app_update";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) return;
        SharedPreferences prefs = context.getSharedPreferences(UpdateState.PREFS, Context.MODE_PRIVATE);
        long requestedAt = prefs.getLong(UpdateState.KEY_INSTALL_REQUESTED_AT, 0);
        prefs.edit().remove(UpdateState.KEY_INSTALL_REQUESTED_AT).commit();
        if (requestedAt == 0 || System.currentTimeMillis() - requestedAt > UpdateState.INSTALL_WINDOW_MS) return;

        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch == null) return;
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(launch);
            Log.i(TAG, "relaunch: startActivity returned");
        } catch (RuntimeException err) {
            Log.i(TAG, "relaunch: startActivity refused: " + err.getClass().getSimpleName());
        }
        postNotification(context, launch);
    }

    private static void postNotification(Context context, Intent launch) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        nm.createNotificationChannel(
            new NotificationChannel(CHANNEL_ID, context.getString(R.string.update_channel_name), NotificationManager.IMPORTANCE_DEFAULT)
        );
        PendingIntent open = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        nm.notify(
            UpdateState.NOTIFICATION_ID,
            new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_recording)
                .setContentTitle(context.getString(R.string.update_done_title))
                .setContentText(context.getString(R.string.update_done_text))
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
        );
        Log.i(TAG, "relaunch: notification posted, enabled=" + nm.areNotificationsEnabled());
    }
}
