package com.asystemofcells.security.capacitor;

import android.Manifest;
import android.util.Base64;

import com.asystemofcells.security.android.DeviceUnlock;
import com.asystemofcells.security.android.LocationReader;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import kotlin.Unit;

/** The bridge web/security-kit looks for. Errors carry a code: declined, unavailable, lost, fail, denied, timeout. */
@CapacitorPlugin(
    name = "AsocSecurity",
    permissions = { @Permission(alias = "location", strings = { Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION }) }
)
public class AsocSecurityPlugin extends Plugin {

    @PluginMethod
    public void deviceSupport(PluginCall call) {
        boolean available = DeviceUnlock.INSTANCE.available(getContext());
        call.resolve(new JSObject().put("available", available).put("kind", available ? "device-unlock" : "none"));
    }

    @PluginMethod
    public void createKey(PluginCall call) {
        String keyId = call.getString("keyId");
        if (keyId == null) {
            call.reject("keyId is needed", "fail");
            return;
        }
        try {
            DeviceUnlock.NewKey key = DeviceUnlock.INSTANCE.createKey("asoc.device." + keyId);
            call.resolve(new JSObject().put("publicKey", key.getPublicKey()).put("hardware", key.getHardware()));
        } catch (Exception e) {
            call.reject("No key could be made", "unavailable", e);
        }
    }

    @PluginMethod
    public void sign(PluginCall call) {
        String keyId = call.getString("keyId");
        String challenge = call.getString("challenge");
        if (keyId == null || challenge == null) {
            call.reject("keyId and challenge are needed", "fail");
            return;
        }
        byte[] bytes;
        try {
            bytes = Base64.decode(challenge, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("The challenge is not base64", "fail");
            return;
        }
        DeviceUnlock.INSTANCE.sign(getActivity(), "asoc.device." + keyId, bytes,
            call.getString("title", "Confirm it is you"), (signature, code) -> {
                if (signature != null) {
                    call.resolve(new JSObject().put("signature", Base64.encodeToString(signature, Base64.NO_WRAP)));
                } else {
                    call.reject("The unlock did not happen", code);
                }
            });
    }

    @PluginMethod
    public void deleteKey(PluginCall call) {
        String keyId = call.getString("keyId");
        if (keyId != null) DeviceUnlock.INSTANCE.deleteKey("asoc.device." + keyId);
        call.resolve();
    }

    @PluginMethod
    public void getFix(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "located");
            return;
        }
        locate(call);
    }

    @PermissionCallback
    private void located(PluginCall call) {
        // With only approximate location allowed the reading still comes, marked by its wide accuracy.
        locate(call);
    }

    private void locate(PluginCall call) {
        boolean high = Boolean.TRUE.equals(call.getBoolean("highAccuracy", true));
        long timeout = call.getInt("timeoutMs", 10_000);
        getActivity().runOnUiThread(() -> LocationReader.INSTANCE.read(getContext(), high, timeout, reading -> {
            if (reading instanceof LocationReader.Reading.Got) {
                LocationReader.Fix fix = ((LocationReader.Reading.Got) reading).getFix();
                JSObject out = new JSObject();
                out.put("lat", fix.getLat());
                out.put("lng", fix.getLng());
                out.put("accuracyM", fix.getAccuracyM());
                out.put("atMs", fix.getAtMillis());
                out.put("mock", fix.getMock());
                call.resolve(new JSObject().put("fix", out));
            } else {
                call.resolve(new JSObject().put("error", ((LocationReader.Reading.Failed) reading).getWhy()));
            }
            return Unit.INSTANCE;
        }));
    }
}
