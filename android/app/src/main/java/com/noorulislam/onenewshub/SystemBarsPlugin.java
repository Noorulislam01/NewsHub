package com.noorulislam.onenewshub;

import android.graphics.Color;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Paints the native strips shown above (status bar) and below (navigation bar) the
 * WebView. Those areas are part of the Android window, not the web page, so they
 * otherwise keep the platform's default grey and look detached from the app.
 * The web layer calls this whenever the theme changes so the strips always match
 * the app's own surface colour, and the system icons stay readable on top.
 */
@CapacitorPlugin(name = "SystemBars")
public class SystemBarsPlugin extends Plugin {

    @PluginMethod
    public void setBackground(PluginCall call) {
        String color = call.getString("color");
        if (color == null) {
            call.reject("A background color is required.");
            return;
        }

        final int parsed;
        try {
            parsed = Color.parseColor(color);
        } catch (IllegalArgumentException error) {
            call.reject("Invalid color: " + color);
            return;
        }

        Boolean darkFlag = call.getBoolean("dark");
        final boolean dark = darkFlag != null && darkFlag;

        getActivity().runOnUiThread(() -> {
            getActivity().getWindow().getDecorView().setBackgroundColor(parsed);
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(
                    getActivity().getWindow(), getActivity().getWindow().getDecorView());
            // Dark theme needs light (white) icons; light theme needs dark icons.
            controller.setAppearanceLightStatusBars(!dark);
            controller.setAppearanceLightNavigationBars(!dark);
        });

        call.resolve();
    }
}
