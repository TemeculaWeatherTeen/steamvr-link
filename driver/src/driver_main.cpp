// Cardboard SteamVR driver.
//
// Adds one 3DoF headset to SteamVR. Its orientation comes from UDP packets
// sent by host/host.py (which got them from the iPhone). SteamVR renders into
// a desktop window (like Valve's driver_null sample) showing both eyes side by
// side; host.py captures that window and streams it to the phone.
//
// Settings live in the "driver_cardboard" section, see
// cardboard/resources/settings/default.vrsettings.

#include <atomic>
#include <chrono>
#include <cstdarg>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>

#include "openvr_driver.h"
#include "pose_receiver.h"

using namespace vr;

#if defined(_WIN32)
  #define HMD_DLL_EXPORT __declspec(dllexport)
#else
  #define HMD_DLL_EXPORT __attribute__((visibility("default")))
#endif

static const char *kSection = "driver_cardboard";

static void Log(const char *fmt, ...) {
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    size_t n = strlen(buf);
    if (n + 2 < sizeof(buf)) { buf[n] = '\n'; buf[n + 1] = 0; }
    if (VRDriverLog()) VRDriverLog()->Log(buf);
}

static std::string GetStr(const char *key, const char *def) {
    char buf[256];
    EVRSettingsError e = VRSettingsError_None;
    VRSettings()->GetString(kSection, key, buf, sizeof(buf), &e);
    return (e == VRSettingsError_None && buf[0]) ? std::string(buf) : std::string(def);
}
static int32_t GetInt(const char *key, int32_t def) {
    EVRSettingsError e = VRSettingsError_None;
    int32_t v = VRSettings()->GetInt32(kSection, key, &e);
    return e == VRSettingsError_None ? v : def;
}
static float GetFlt(const char *key, float def) {
    EVRSettingsError e = VRSettingsError_None;
    float v = VRSettings()->GetFloat(kSection, key, &e);
    return e == VRSettingsError_None ? v : def;
}
static bool GetBoolean(const char *key, bool def) {
    EVRSettingsError e = VRSettingsError_None;
    bool v = VRSettings()->GetBool(kSection, key, &e);
    return e == VRSettingsError_None ? v : def;
}

// ------------------------------------------------------------------------
class CardboardHmd : public ITrackedDeviceServerDriver, public IVRDisplayComponent {
public:
    CardboardHmd() {
        serial_ = GetStr("serialNumber", "CARDBOARD-0001");
        model_ = GetStr("modelNumber", "Cardboard iPhone");
        win_x_ = GetInt("windowX", 0);
        win_y_ = GetInt("windowY", 0);
        win_w_ = GetInt("windowWidth", 1280);
        win_h_ = GetInt("windowHeight", 720);
        // Per-eye render size. Each eye fills half of the window.
        render_w_ = GetInt("renderWidth", win_w_ / 2);
        render_h_ = GetInt("renderHeight", win_h_);
        freq_ = GetFlt("displayFrequency", 60.f);
        ipd_ = GetFlt("ipd", 0.063f);
        height_ = GetFlt("height", 1.6f);
        head_model_ = GetBoolean("applyHeadModel", true);
        tan_half_h_ = std::tan(GetFlt("horizontalFovDegrees", 90.f) * 0.5f * 3.14159265f / 180.f);
        // Keep pixels square: vertical extent follows the per-eye aspect ratio.
        tan_half_v_ = tan_half_h_ * float(render_h_) / float(render_w_);
        port_ = static_cast<uint16_t>(GetInt("udpPort", 9876));
        Log("cardboard: window %dx%d at (%d,%d), eye %dx%d, port %u", win_w_, win_h_, win_x_, win_y_,
            render_w_, render_h_, (unsigned)port_);
    }

    const char *Serial() const { return serial_.c_str(); }

    // ---- ITrackedDeviceServerDriver
    EVRInitError Activate(uint32_t id) override {
        id_ = id;
        PropertyContainerHandle_t c = VRProperties()->TrackedDeviceToPropertyContainer(id_);
        VRProperties()->SetStringProperty(c, Prop_ModelNumber_String, model_.c_str());
        VRProperties()->SetStringProperty(c, Prop_ManufacturerName_String, "Cardboard SteamVR");
        VRProperties()->SetStringProperty(c, Prop_TrackingSystemName_String, "cardboard");
        VRProperties()->SetStringProperty(c, Prop_SerialNumber_String, serial_.c_str());
        VRProperties()->SetStringProperty(c, Prop_RenderModelName_String, "generic_hmd");
        VRProperties()->SetFloatProperty(c, Prop_UserIpdMeters_Float, ipd_);
        VRProperties()->SetFloatProperty(c, Prop_UserHeadToEyeDepthMeters_Float, 0.f);
        VRProperties()->SetFloatProperty(c, Prop_DisplayFrequency_Float, freq_);
        VRProperties()->SetFloatProperty(c, Prop_SecondsFromVsyncToPhotons_Float, 0.011f);
        VRProperties()->SetBoolProperty(c, Prop_IsOnDesktop_Bool, true);
        VRProperties()->SetBoolProperty(c, Prop_WillDriftInYaw_Bool, true);  // phone yaw has no absolute reference
        VRProperties()->SetBoolProperty(c, Prop_DeviceIsWireless_Bool, true);
        VRProperties()->SetBoolProperty(c, Prop_DeviceIsCharging_Bool, false);
        VRProperties()->SetFloatProperty(c, Prop_DeviceBatteryPercentage_Float, 1.f);
        VRProperties()->SetBoolProperty(c, Prop_HasDisplayComponent_Bool, true);
        VRProperties()->SetBoolProperty(c, Prop_HasCamera_Bool, false);
        VRProperties()->SetBoolProperty(c, Prop_ContainsProximitySensor_Bool, false);
        VRProperties()->SetUint64Property(c, Prop_CurrentUniverseId_Uint64, 2);

        receiver_ = std::make_unique<PoseReceiver>(
            port_,
            [this](const HeadQuat &q) { OnPacket(q); },
            [this] { PushPose(); });
        if (!receiver_->start())
            Log("cardboard: could not bind udp 127.0.0.1:%u (is another program using it?)", (unsigned)port_);
        else
            Log("cardboard: listening on udp 127.0.0.1:%u", (unsigned)port_);
        active_ = true;
        PushPose();
        return VRInitError_None;
    }

    void Deactivate() override {
        active_ = false;
        if (receiver_) receiver_->stop();
        receiver_.reset();
        id_ = k_unTrackedDeviceIndexInvalid;
    }

    void EnterStandby() override {}

    void *GetComponent(const char *name) override {
        if (!strcmp(name, IVRDisplayComponent_Version)) return static_cast<IVRDisplayComponent *>(this);
        return nullptr;
    }

    void DebugRequest(const char *, char *resp, uint32_t size) override {
        if (size > 0) resp[0] = 0;
    }

    DriverPose_t GetPose() override { return BuildPose(); }

    // ---- IVRDisplayComponent
    void GetWindowBounds(int32_t *x, int32_t *y, uint32_t *w, uint32_t *h) override {
        *x = win_x_; *y = win_y_; *w = win_w_; *h = win_h_;
    }
    bool IsDisplayOnDesktop() override { return true; }
    bool IsDisplayRealDisplay() override { return false; }
    void GetRecommendedRenderTargetSize(uint32_t *w, uint32_t *h) override {
        *w = render_w_; *h = render_h_;
    }
    void GetEyeOutputViewport(EVREye eye, uint32_t *x, uint32_t *y, uint32_t *w, uint32_t *h) override {
        *y = 0;
        *w = win_w_ / 2;
        *h = win_h_;
        *x = (eye == Eye_Left) ? 0 : win_w_ / 2;
    }
    void GetProjectionRaw(EVREye, float *l, float *r, float *t, float *b) override {
        *l = -tan_half_h_; *r = tan_half_h_;
        *t = -tan_half_v_; *b = tan_half_v_;   // OpenVR raw projection: top is negative
    }
    DistortionCoordinates_t ComputeDistortion(EVREye, float u, float v) override {
        // No distortion here: the phone applies the lens correction in its shader.
        DistortionCoordinates_t d;
        d.rfRed[0] = d.rfGreen[0] = d.rfBlue[0] = u;
        d.rfRed[1] = d.rfGreen[1] = d.rfBlue[1] = v;
        return d;
    }
    bool ComputeInverseDistortion(HmdVector2_t *out, EVREye, uint32_t, float u, float v) override {
        out->v[0] = u; out->v[1] = v;
        return true;
    }

private:
    void OnPacket(const HeadQuat &q) {
        {
            std::lock_guard<std::mutex> lk(m_);
            q_ = q;
        }
        if (!connected_.exchange(true)) Log("cardboard: phone orientation is arriving");
        PushPose();
    }

    DriverPose_t BuildPose() {
        HeadQuat q;
        {
            std::lock_guard<std::mutex> lk(m_);
            q = q_;
        }
        DriverPose_t p = {};
        p.poseIsValid = true;
        p.deviceIsConnected = true;
        p.result = TrackingResult_Running_OK;
        p.willDriftInYaw = true;
        p.shouldApplyHeadModel = head_model_;
        p.qWorldFromDriverRotation.w = 1.0;
        p.qDriverFromHeadRotation.w = 1.0;
        p.qRotation.w = q.w;
        p.qRotation.x = q.x;
        p.qRotation.y = q.y;
        p.qRotation.z = q.z;
        p.vecPosition[0] = 0.0;
        p.vecPosition[1] = height_;
        p.vecPosition[2] = 0.0;
        return p;
    }

    void PushPose() {
        if (!active_ || id_ == k_unTrackedDeviceIndexInvalid) return;
        VRServerDriverHost()->TrackedDevicePoseUpdated(id_, BuildPose(), sizeof(DriverPose_t));
    }

    std::string serial_, model_;
    int32_t win_x_, win_y_, render_w_, render_h_;
    uint32_t win_w_, win_h_;
    float freq_, ipd_, height_, tan_half_h_, tan_half_v_;
    bool head_model_;
    uint16_t port_;

    std::atomic<bool> active_{false};
    std::atomic<bool> connected_{false};
    uint32_t id_ = k_unTrackedDeviceIndexInvalid;
    std::mutex m_;
    HeadQuat q_;
    std::unique_ptr<PoseReceiver> receiver_;
};

// ------------------------------------------------------------------------
class CardboardProvider : public IServerTrackedDeviceProvider {
public:
    EVRInitError Init(IVRDriverContext *ctx) override {
        VR_INIT_SERVER_DRIVER_CONTEXT(ctx);
        if (!GetBoolean("enable", true)) return VRInitError_Driver_Failed;
        hmd_ = std::make_unique<CardboardHmd>();
        VRServerDriverHost()->TrackedDeviceAdded(hmd_->Serial(), TrackedDeviceClass_HMD, hmd_.get());
        return VRInitError_None;
    }
    void Cleanup() override { hmd_.reset(); }
    const char *const *GetInterfaceVersions() override { return k_InterfaceVersions; }
    void RunFrame() override {}
    bool ShouldBlockStandbyMode() override { return false; }
    void EnterStandby() override {}
    void LeaveStandby() override {}

private:
    std::unique_ptr<CardboardHmd> hmd_;
};

static CardboardProvider g_provider;

extern "C" HMD_DLL_EXPORT void *HmdDriverFactory(const char *name, int *return_code) {
    if (name && !strcmp(name, IServerTrackedDeviceProvider_Version)) return &g_provider;
    if (return_code) *return_code = VRInitError_Init_InterfaceNotFound;
    return nullptr;
}
