package app.lydia.assistant

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/** Error with a stable machine-readable [code] for the JS bridge. */
class AutomationException(val code: String, message: String) : Exception(message)

/**
 * Shared app-private storage for Phase 5+6. One prefs file so the
 * accessibility service, notification listener, and plugin all see the
 * same kill switch / routines / geofences / notification history.
 */
object AutomationStore {
    private const val PREFS_NAME = "lydia_automation"
    const val KEY_KILL_SWITCH = "kill_switch"
    const val KEY_CAR_MODE = "car_mode"
    const val KEY_ROUTINES = "routines_json"
    const val KEY_GEOFENCES = "geofences_json"
    const val KEY_NOTIFICATIONS = "notifications_json"

    /** Guards read-modify-write of the JSON lists across threads. */
    val lock = Any()

    fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isKillSwitchEngaged(context: Context): Boolean =
        prefs(context).getBoolean(KEY_KILL_SWITCH, false)

    fun readArray(context: Context, key: String): JSONArray {
        val raw = prefs(context).getString(key, null) ?: return JSONArray()
        return try {
            JSONArray(raw)
        } catch (e: Exception) {
            JSONArray()
        }
    }

    fun writeArray(context: Context, key: String, value: JSONArray) {
        prefs(context).edit().putString(key, value.toString()).apply()
    }
}

/**
 * Phase 5+6 bridge: accessibility status/snapshot/act/screenshot,
 * notifications list/reply, routines (trigger phrase -> device commands),
 * geofences, car-mode flag, kill switch.
 *
 * Confirmation tiers (enforced natively where noted; JS mirrors them in
 * src/automation.ts so the UI can ask before calling):
 *  - Tier 0, read-only: status, snapshot, screenshot, listNotifications,
 *    listRoutines/listGeofences. No confirmation.
 *  - Tier 1, reversible: back/home/recents/scroll/focus/type/clearText/
 *    plain click/tap/swipe, routine runs with no call/text command.
 *    No confirmation.
 *  - Tier 2, consequential: clicking a send/pay/buy/delete/…-looking
 *    element (enforced in LydiaAccessibilityService), replying to a
 *    notification (enforced here), running a routine that contains a
 *    call/text command (enforced in JS before executing). Requires
 *    `confirmed=true`, passed only after the user confirms in the UI.
 *  - Always blocked: reading/typing password fields, and everything
 *    while the kill switch is engaged. No confirmation overrides these.
 *
 * Routines store device commands as opaque JSON objects matching the
 * DeviceCommand union in src/deviceControl.ts. Native never executes
 * them; JS runs them through the existing executeDeviceCommand path, so
 * there is exactly one implementation of "open app / media / timer / …".
 *
 * Geofences use LocationManager (no Play services dependency in this
 * app). The watch runs while the app process is alive; a killed app
 * cannot fire geofences until reopened — see phase56 notes for the
 * Play-services upgrade path if that ever matters.
 */
@CapacitorPlugin(
    name = "Automation",
    permissions = [
        Permission(
            strings = [
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION,
            ],
            alias = "location",
        ),
    ],
)
class AutomationPlugin : Plugin() {

    companion object {
        /**
         * Shown in-app before sending the user to either Settings screen.
         * Keep in sync with the accessibility_service_config description.
         */
        const val DISCLOSURE =
            "Automation lets Lydia read the current screen in other apps and tap, " +
                "type, scroll, and take screenshots when you ask her to, read your " +
                "notifications so she can summarize and reply to them, and run " +
                "routines you create. Password fields are never read or typed " +
                "into. Nothing runs in the background except geofence checks you " +
                "set up. The kill switch pauses all of it instantly, and you can " +
                "turn either permission off in Android Settings at any time."
    }

    private var geofenceWatching = false
    private var locationListener: LocationListener? = null

    override fun load() {
        super.load()
        NotificationListener.onPosted = { json ->
            runCatching { notifyListeners("notification", JSObject.fromJSONObject(json)) }
        }
        startGeofenceWatchIfNeeded()
    }

    override fun handleOnDestroy() {
        NotificationListener.onPosted = null
        stopGeofenceWatch()
        super.handleOnDestroy()
    }

    /* ---------------- Status / settings / switches ---------------- */

    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(
            JSObject()
                .put("native", true)
                .put("disclosure", DISCLOSURE)
                .put("killSwitch", AutomationStore.isKillSwitchEngaged(context))
                .put("carMode", AutomationStore.prefs(context).getBoolean(AutomationStore.KEY_CAR_MODE, false))
                .put("accessibility", JSObject()
                    .put("enabled", isAccessibilityEnabled())
                    .put("running", LydiaAccessibilityService.isRunning())
                    .put("foregroundPackage", LydiaAccessibilityService.instance?.foregroundPackage ?: "")
                    .put("screenshotSupported", Build.VERSION.SDK_INT >= Build.VERSION_CODES.R))
                .put("notifications", JSObject()
                    .put("granted", NotificationListener.isAccessGranted(context))
                    .put("connected", NotificationListener.isConnected()))
                .put("locationPermission", hasLocationPermission())
                .put("geofenceWatching", geofenceWatching),
        )
    }

    private fun isAccessibilityEnabled(): Boolean {
        val enabled = Settings.Secure.getString(
            context.contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
        val mine = ComponentName(context, LydiaAccessibilityService::class.java)
        return enabled.split(':').any { ComponentName.unflattenFromString(it) == mine }
    }

    @PluginMethod
    fun openAccessibilitySettings(call: PluginCall) =
        openSettings(call, Settings.ACTION_ACCESSIBILITY_SETTINGS)

    @PluginMethod
    fun openNotificationSettings(call: PluginCall) =
        openSettings(call, Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)

    private fun openSettings(call: PluginCall, action: String) {
        try {
            val intent = Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            call.resolve(JSObject().put("opened", true))
        } catch (e: Exception) {
            call.reject("Could not open Settings: ${e.message}", "ACTION_FAILED")
        }
    }

    @PluginMethod
    fun setKillSwitch(call: PluginCall) {
        val engaged = call.getBoolean("engaged")
            ?: return call.reject("setKillSwitch needs { engaged: boolean }.", "BAD_ARGS")
        AutomationStore.prefs(context).edit()
            .putBoolean(AutomationStore.KEY_KILL_SWITCH, engaged)
            .apply()
        notifyListeners("killSwitchChanged", JSObject().put("engaged", engaged))
        call.resolve(JSObject().put("engaged", engaged))
    }

    @PluginMethod
    fun getCarMode(call: PluginCall) {
        call.resolve(
            JSObject().put(
                "enabled",
                AutomationStore.prefs(context).getBoolean(AutomationStore.KEY_CAR_MODE, false),
            ),
        )
    }

    @PluginMethod
    fun setCarMode(call: PluginCall) {
        val enabled = call.getBoolean("enabled")
            ?: return call.reject("setCarMode needs { enabled: boolean }.", "BAD_ARGS")
        AutomationStore.prefs(context).edit()
            .putBoolean(AutomationStore.KEY_CAR_MODE, enabled)
            .apply()
        notifyListeners("carModeChanged", JSObject().put("enabled", enabled))
        call.resolve(JSObject().put("enabled", enabled))
    }

    /* ---------------- Accessibility: snapshot / act / screenshot ---------------- */

    private fun serviceOrReject(call: PluginCall): LydiaAccessibilityService? {
        val service = LydiaAccessibilityService.instance
        if (service == null) {
            call.reject(
                "Lydia's accessibility service is not on. Turn it on in Android Settings → Accessibility → Lydia.",
                "NOT_ENABLED",
            )
        }
        return service
    }

    @PluginMethod
    fun snapshot(call: PluginCall) {
        val service = serviceOrReject(call) ?: return
        try {
            val behind = call.getBoolean("behindPanel") == true
            if (behind && activity !is AssistantPanelActivity)
                return call.reject("Use the assistant panel over another app.", "NO_WINDOW")
            val result = service.snapshot(call.getInt("maxNodes") ?: 300, behind)
            call.resolve(JSObject.fromJSONObject(result))
        } catch (e: AutomationException) {
            call.reject(e.message ?: "Snapshot failed.", e.code)
        } catch (e: Exception) {
            call.reject(e.message ?: "Snapshot failed.", "ACTION_FAILED")
        }
    }

    @PluginMethod
    fun act(call: PluginCall) {
        val service = serviceOrReject(call) ?: return
        val action = call.getString("action")?.takeIf { it.isNotBlank() }
            ?: return call.reject("act needs an action.", "BAD_ARGS")
        service.act(
            action = action,
            index = call.getInt("index"),
            snapshotId = call.getDouble("snapshotId")?.toLong(),
            text = call.getString("text"),
            append = call.getBoolean("append") ?: false,
            direction = call.getString("direction"),
            x = call.getInt("x"),
            y = call.getInt("y"),
            x2 = call.getInt("x2"),
            y2 = call.getInt("y2"),
            durationMs = call.getDouble("durationMs")?.toLong(),
            confirmed = call.getBoolean("confirmed") ?: false,
        ) { detail, error ->
            if (error != null) {
                call.reject(error.message ?: "Action failed.", error.code)
            } else {
                call.resolve(JSObject().put("ok", true).put("action", action).put("detail", detail ?: ""))
            }
        }
    }

    @PluginMethod
    fun screenshot(call: PluginCall) {
        val service = serviceOrReject(call) ?: return
        service.screenshot(
            quality = call.getInt("quality") ?: 70,
            maxDimension = call.getInt("maxDimension") ?: 1280,
        ) { result, error ->
            when {
                error != null -> call.reject(error.message ?: "Screenshot failed.", error.code)
                result != null -> runCatching { call.resolve(JSObject.fromJSONObject(result)) }
                    .onFailure { call.reject("Screenshot failed.", "ACTION_FAILED") }
                else -> call.reject("Screenshot failed.", "ACTION_FAILED")
            }
        }
    }

    /* ---------------- Notifications ---------------- */

    @PluginMethod
    fun listNotifications(call: PluginCall) {
        val limit = (call.getInt("limit") ?: 20).coerceIn(1, NotificationListener.MAX_STORED)
        val activeOnly = call.getBoolean("activeOnly") ?: false
        val stored = NotificationListener.readStored(context)
        val out = JSArray()
        for (i in 0 until stored.length()) {
            if (out.length() >= limit) break
            val item = stored.optJSONObject(i) ?: continue
            if (activeOnly && !item.optBoolean("active", true)) continue
            out.put(item)
        }
        call.resolve(
            JSObject()
                .put("notifications", out)
                .put("granted", NotificationListener.isAccessGranted(context))
                .put("connected", NotificationListener.isConnected()),
        )
    }

    @PluginMethod
    fun replyNotification(call: PluginCall) {
        // Tier 2: sending a message as the user always needs confirmation.
        if (call.getBoolean("confirmed") != true) {
            return call.reject(
                "Replying to a notification sends a message as you and needs confirmation first.",
                "CONFIRMATION_REQUIRED",
            )
        }
        val key = call.getString("key")?.takeIf { it.isNotBlank() }
            ?: return call.reject("replyNotification needs the notification key.", "BAD_ARGS")
        val text = call.getString("text")?.takeIf { it.isNotBlank() }
            ?: return call.reject("replyNotification needs reply text.", "BAD_ARGS")
        val listener = NotificationListener.instance
            ?: return call.reject(
                "Notification access is not connected. Turn it on in Android Settings → Notification access → Lydia.",
                "NOT_ENABLED",
            )
        try {
            listener.reply(key, text)
            call.resolve(JSObject().put("ok", true))
        } catch (e: AutomationException) {
            call.reject(e.message ?: "Reply failed.", e.code)
        }
    }

    /* ---------------- Routines ---------------- */

    private fun routines(): JSONArray =
        AutomationStore.readArray(context, AutomationStore.KEY_ROUTINES)

    @PluginMethod
    fun listRoutines(call: PluginCall) {
        call.resolve(JSObject().put("routines", routines()))
    }

    @PluginMethod
    fun saveRoutine(call: PluginCall) {
        val name = call.getString("name")?.trim()?.takeIf { it.isNotEmpty() }
            ?: return call.reject("A routine needs a name.", "BAD_ARGS")
        val trigger = call.getString("trigger")?.trim()?.takeIf { it.isNotEmpty() }
            ?: return call.reject("A routine needs a trigger phrase.", "BAD_ARGS")
        val commands = call.getArray("commands")
            ?: return call.reject("A routine needs a commands list.", "BAD_ARGS")
        if (commands.length() == 0 || commands.length() > 20) {
            return call.reject("A routine needs between 1 and 20 commands.", "BAD_ARGS")
        }
        for (i in 0 until commands.length()) {
            val command = commands.optJSONObject(i)
            if (command == null || command.optString("kind").isBlank()) {
                return call.reject(
                    "Every routine command must be a device command object with a kind.",
                    "BAD_ARGS",
                )
            }
        }
        val id = call.getString("id")?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val now = System.currentTimeMillis()
        synchronized(AutomationStore.lock) {
            val existing = routines()
            if (existing.length() >= 100 && (0 until existing.length()).none {
                    existing.optJSONObject(it)?.optString("id") == id
                }
            ) {
                return call.reject("Routine limit reached (100). Delete one first.", "BAD_ARGS")
            }
            val out = JSONArray()
            var createdAt = now
            for (i in 0 until existing.length()) {
                val item = existing.optJSONObject(i) ?: continue
                if (item.optString("id") == id) {
                    createdAt = item.optLong("createdAt", now)
                } else {
                    out.put(item)
                }
            }
            val routine = JSONObject()
                .put("id", id)
                .put("name", name.take(80))
                .put("trigger", trigger.take(120))
                .put("commands", commands)
                .put("enabled", call.getBoolean("enabled") ?: true)
                .put("createdAt", createdAt)
                .put("updatedAt", now)
            out.put(routine)
            AutomationStore.writeArray(context, AutomationStore.KEY_ROUTINES, out)
            call.resolve(JSObject().put("routine", routine))
        }
    }

    @PluginMethod
    fun deleteRoutine(call: PluginCall) {
        val id = call.getString("id")?.takeIf { it.isNotBlank() }
            ?: return call.reject("deleteRoutine needs an id.", "BAD_ARGS")
        synchronized(AutomationStore.lock) {
            val existing = routines()
            val out = JSONArray()
            var removed = false
            for (i in 0 until existing.length()) {
                val item = existing.optJSONObject(i) ?: continue
                if (item.optString("id") == id) removed = true else out.put(item)
            }
            AutomationStore.writeArray(context, AutomationStore.KEY_ROUTINES, out)
            call.resolve(JSObject().put("removed", removed))
        }
    }

    /** Exact normalized trigger (or "run <name>") match. Null when none. */
    @PluginMethod
    fun matchRoutine(call: PluginCall) {
        val phrase = call.getString("phrase") ?: ""
        val normalized = normalizePhrase(phrase)
        val all = routines()
        var match: JSONObject? = null
        for (i in 0 until all.length()) {
            val routine = all.optJSONObject(i) ?: continue
            if (!routine.optBoolean("enabled", true)) continue
            val trigger = normalizePhrase(routine.optString("trigger"))
            val byName = "run " + normalizePhrase(routine.optString("name"))
            if (normalized.isNotEmpty() && (normalized == trigger || normalized == byName)) {
                match = routine
                break
            }
        }
        val result = JSObject()
        if (match != null) result.put("routine", match) else result.put("routine", JSONObject.NULL)
        call.resolve(result)
    }

    private fun normalizePhrase(raw: String): String = raw
        .lowercase()
        .replace(Regex("""^(hey\s+lydia|lydia)[,!\s]+"""), "")
        .replace(Regex("""^(please\s+|can you\s+|could you\s+)"""), "")
        .replace(Regex("""[^a-z0-9 ]"""), " ")
        .replace(Regex("""\s+"""), " ")
        .trim()

    /* ---------------- Geofences (LocationManager) ---------------- */

    private fun geofences(): JSONArray =
        AutomationStore.readArray(context, AutomationStore.KEY_GEOFENCES)

    private fun hasLocationPermission(): Boolean =
        context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED ||
            context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    @PluginMethod
    fun requestLocationPermission(call: PluginCall) {
        if (hasLocationPermission()) {
            call.resolve(JSObject().put("granted", true))
            return
        }
        requestPermissionForAlias("location", call, "locationPermissionCallback")
    }

    @PermissionCallback
    fun locationPermissionCallback(call: PluginCall) {
        val granted = hasLocationPermission()
        if (granted) startGeofenceWatchIfNeeded()
        call.resolve(JSObject().put("granted", granted))
    }

    @PluginMethod
    fun listGeofences(call: PluginCall) {
        call.resolve(
            JSObject()
                .put("geofences", geofences())
                .put("watching", geofenceWatching)
                .put("locationPermission", hasLocationPermission()),
        )
    }

    @PluginMethod
    fun saveGeofence(call: PluginCall) {
        val name = call.getString("name")?.trim()?.takeIf { it.isNotEmpty() }
            ?: return call.reject("A geofence needs a name.", "BAD_ARGS")
        val latitude = call.getDouble("latitude")
            ?: return call.reject("A geofence needs a latitude.", "BAD_ARGS")
        val longitude = call.getDouble("longitude")
            ?: return call.reject("A geofence needs a longitude.", "BAD_ARGS")
        if (latitude !in -90.0..90.0 || longitude !in -180.0..180.0) {
            return call.reject("Latitude/longitude out of range.", "BAD_ARGS")
        }
        val triggerOn = (call.getString("triggerOn") ?: "enter").lowercase()
        if (triggerOn !in setOf("enter", "exit", "both")) {
            return call.reject("triggerOn must be enter, exit, or both.", "BAD_ARGS")
        }
        val id = call.getString("id")?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        synchronized(AutomationStore.lock) {
            val existing = geofences()
            val out = JSONArray()
            var previousInside: Boolean? = null
            for (i in 0 until existing.length()) {
                val item = existing.optJSONObject(i) ?: continue
                if (item.optString("id") == id) {
                    if (item.has("inside")) previousInside = item.optBoolean("inside")
                } else {
                    out.put(item)
                }
            }
            if (out.length() >= 50) {
                return call.reject("Geofence limit reached (50). Delete one first.", "BAD_ARGS")
            }
            val fence = JSONObject()
                .put("id", id)
                .put("name", name.take(80))
                .put("latitude", latitude)
                .put("longitude", longitude)
                .put("radiusMeters", (call.getDouble("radiusMeters") ?: 200.0).coerceIn(25.0, 20_000.0))
                .put("triggerOn", triggerOn)
                .put("routineId", call.getString("routineId") ?: "")
                .put("enabled", call.getBoolean("enabled") ?: true)
            if (previousInside != null) fence.put("inside", previousInside)
            out.put(fence)
            AutomationStore.writeArray(context, AutomationStore.KEY_GEOFENCES, out)
            call.resolve(JSObject().put("geofence", fence))
        }
        startGeofenceWatchIfNeeded()
    }

    @PluginMethod
    fun deleteGeofence(call: PluginCall) {
        val id = call.getString("id")?.takeIf { it.isNotBlank() }
            ?: return call.reject("deleteGeofence needs an id.", "BAD_ARGS")
        synchronized(AutomationStore.lock) {
            val existing = geofences()
            val out = JSONArray()
            var removed = false
            for (i in 0 until existing.length()) {
                val item = existing.optJSONObject(i) ?: continue
                if (item.optString("id") == id) removed = true else out.put(item)
            }
            AutomationStore.writeArray(context, AutomationStore.KEY_GEOFENCES, out)
            call.resolve(JSObject().put("removed", removed))
        }
        if (geofences().length() == 0) stopGeofenceWatch()
    }

    /**
     * One-shot evaluation against the best last-known location. Also the
     * path the watch listener uses on each fix. Transitions emit a
     * "geofence" event and, when a routine is attached, a retained
     * "routineTriggered" event for JS to execute (with Tier 2 checks).
     * The first fix for a fence only records inside/outside — it never
     * fires, so adding a "home" fence while at home does nothing.
     */
    @PluginMethod
    fun checkGeofences(call: PluginCall) {
        if (!hasLocationPermission()) {
            return call.reject(
                "Location permission is not granted, so geofences cannot be checked.",
                "PERMISSION_DENIED",
            )
        }
        val location = bestLastKnownLocation()
            ?: return call.reject(
                "No location fix yet. Open Maps once or wait for GPS, then try again.",
                "NO_LOCATION",
            )
        val states = evaluateGeofences(location)
        call.resolve(
            JSObject()
                .put("states", states)
                .put("latitude", location.latitude)
                .put("longitude", location.longitude)
                .put("accuracyMeters", if (location.hasAccuracy()) location.accuracy.toDouble() else -1.0)
                .put("fixAt", location.time),
        )
    }

    @PluginMethod
    fun startGeofenceWatch(call: PluginCall) {
        if (!hasLocationPermission()) {
            return call.reject(
                "Location permission is not granted, so the geofence watch cannot start.",
                "PERMISSION_DENIED",
            )
        }
        startGeofenceWatchIfNeeded(force = true)
        call.resolve(JSObject().put("watching", geofenceWatching))
    }

    @PluginMethod
    fun stopGeofenceWatch(call: PluginCall) {
        stopGeofenceWatch()
        call.resolve(JSObject().put("watching", false))
    }

    private fun bestLastKnownLocation(): Location? {
        val manager = context.getSystemService(LocationManager::class.java) ?: return null
        var best: Location? = null
        for (provider in listOf(
            LocationManager.GPS_PROVIDER,
            LocationManager.NETWORK_PROVIDER,
            LocationManager.PASSIVE_PROVIDER,
        )) {
            val candidate = try {
                @Suppress("MissingPermission")
                manager.getLastKnownLocation(provider)
            } catch (e: Exception) {
                null
            } ?: continue
            val current = best
            if (current == null || candidate.time > current.time) best = candidate
        }
        return best
    }

    private fun evaluateGeofences(location: Location): JSONArray {
        val states = JSONArray()
        val pendingEvents = mutableListOf<Triple<JSONObject, String, Double>>()
        synchronized(AutomationStore.lock) {
            val fences = geofences()
            var changed = false
            for (i in 0 until fences.length()) {
                val fence = fences.optJSONObject(i) ?: continue
                val distance = FloatArray(1)
                Location.distanceBetween(
                    location.latitude,
                    location.longitude,
                    fence.optDouble("latitude"),
                    fence.optDouble("longitude"),
                    distance,
                )
                val inside = distance[0] <= fence.optDouble("radiusMeters", 200.0)
                val wasInside = if (fence.has("inside")) fence.optBoolean("inside") else null
                val transition = when {
                    wasInside == null || wasInside == inside -> ""
                    inside -> "enter"
                    else -> "exit"
                }
                if (wasInside != inside) {
                    fence.put("inside", inside)
                    changed = true
                }
                states.put(
                    JSONObject()
                        .put("id", fence.optString("id"))
                        .put("name", fence.optString("name"))
                        .put("inside", inside)
                        .put("distanceMeters", distance[0].toDouble())
                        .put("transition", transition),
                )
                if (transition.isNotEmpty() &&
                    fence.optBoolean("enabled", true) &&
                    !AutomationStore.isKillSwitchEngaged(context)
                ) {
                    val triggerOn = fence.optString("triggerOn", "enter")
                    if (triggerOn == "both" || triggerOn == transition) {
                        pendingEvents.add(Triple(fence, transition, distance[0].toDouble()))
                    }
                }
            }
            if (changed) AutomationStore.writeArray(context, AutomationStore.KEY_GEOFENCES, fences)
        }
        // Emit after releasing the lock: listeners may call back into JS.
        pendingEvents.forEach { (fence, transition, distance) ->
            emitGeofenceEvent(fence, transition, distance)
        }
        return states
    }

    private fun emitGeofenceEvent(fence: JSONObject, transition: String, distanceMeters: Double) {
        runCatching {
            notifyListeners(
                "geofence",
                JSObject()
                    .put("geofenceId", fence.optString("id"))
                    .put("name", fence.optString("name"))
                    .put("transition", transition)
                    .put("distanceMeters", distanceMeters),
            )
        }
        val routineId = fence.optString("routineId")
        if (routineId.isBlank()) return
        val all = routines()
        for (i in 0 until all.length()) {
            val routine = all.optJSONObject(i) ?: continue
            if (routine.optString("id") == routineId && routine.optBoolean("enabled", true)) {
                runCatching {
                    notifyListeners(
                        "routineTriggered",
                        JSObject()
                            .put("routine", routine)
                            .put("source", "geofence")
                            .put("geofenceName", fence.optString("name"))
                            .put("transition", transition),
                        true, // retain until JS is listening (app was backgrounded)
                    )
                }
                break
            }
        }
    }

    private fun startGeofenceWatchIfNeeded(force: Boolean = false) {
        if (geofenceWatching) return
        if (!hasLocationPermission()) return
        if (!force && geofences().length() == 0) return
        val manager = context.getSystemService(LocationManager::class.java) ?: return
        val listener = object : LocationListener {
            override fun onLocationChanged(location: Location) {
                evaluateGeofences(location)
            }

            @Deprecated("Required override on older APIs")
            override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
            override fun onProviderEnabled(provider: String) = Unit
            override fun onProviderDisabled(provider: String) = Unit
        }
        var registered = false
        for (provider in listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)) {
            try {
                @Suppress("MissingPermission")
                manager.requestLocationUpdates(provider, 60_000L, 25f, listener)
                registered = true
            } catch (e: Exception) {
                // Provider missing/disabled on this device; the other may work.
            }
        }
        if (registered) {
            locationListener = listener
            geofenceWatching = true
        }
    }

    private fun stopGeofenceWatch() {
        val listener = locationListener ?: run {
            geofenceWatching = false
            return
        }
        try {
            context.getSystemService(LocationManager::class.java)?.removeUpdates(listener)
        } catch (e: Exception) {
            // Already unregistered.
        }
        locationListener = null
        geofenceWatching = false
    }
}
