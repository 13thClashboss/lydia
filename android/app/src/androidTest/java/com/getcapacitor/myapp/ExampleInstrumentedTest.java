package com.getcapacitor.myapp;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Instrumented test, which will execute on an Android device.
 *
 * @see <a href="http://d.android.com/tools/testing">Testing documentation</a>
 */
@RunWith(AndroidJUnit4.class)
public class ExampleInstrumentedTest {

    @Test
    public void assistantAndLauncherUseSeparateTasks() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String pkg = context.getPackageName();
        assertEquals("app.lydia.assistant", pkg);
        PackageManager pm = context.getPackageManager();
        Intent launcher = pm.getLaunchIntentForPackage(pkg);
        assertNotNull(launcher);
        ActivityInfo main = pm.getActivityInfo(launcher.getComponent(), 0);
        assertEquals(pkg + ".MainActivity", main.name);
        for (String action : new String[]{Intent.ACTION_ASSIST, Intent.ACTION_VOICE_COMMAND}) {
            Intent request = new Intent(action).setPackage(pkg);
            ActivityInfo panel = pm.resolveActivity(request, PackageManager.MATCH_DEFAULT_ONLY).activityInfo;
            assertEquals(pkg + ".AssistantPanelActivity", panel.name);
            assertNotEquals(main.taskAffinity, panel.taskAffinity);
            assertTrue((panel.flags & ActivityInfo.FLAG_EXCLUDE_FROM_RECENTS) != 0);
        }
    }
}
