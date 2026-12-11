// Receives the head-orientation UDP packets sent by host/host.py.
// No OpenVR dependency, so it can be tested on its own (see tests/).
//
// Packet (32 bytes, little-endian):
//   char[4] "VRQ1" | uint32 seq | float32 x,y,z,w | float64 phone_ms
#pragma once

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <functional>
#include <thread>

#ifdef _WIN32
  #ifndef WIN32_LEAN_AND_MEAN
    #define WIN32_LEAN_AND_MEAN
  #endif
  #ifndef NOMINMAX
    #define NOMINMAX
  #endif
  #include <winsock2.h>
  #include <ws2tcpip.h>
  using sock_t = SOCKET;
  static const sock_t kBadSock = INVALID_SOCKET;
  static inline void sock_close(sock_t s) { closesocket(s); }
#else
  #include <arpa/inet.h>
  #include <netinet/in.h>
  #include <sys/socket.h>
  #include <sys/time.h>
  #include <unistd.h>
  using sock_t = int;
  static const sock_t kBadSock = -1;
  static inline void sock_close(sock_t s) { close(s); }
#endif

struct HeadQuat {
    float x = 0, y = 0, z = 0, w = 1;
};

#pragma pack(push, 1)
struct WirePacket {
    char magic[4];
    uint32_t seq;
    float q[4];
    double phone_ms;
};
#pragma pack(pop)
static_assert(sizeof(WirePacket) == 32, "packet layout must match host.py");

class PoseReceiver {
public:
    // Called on the receiver thread for every new packet.
    using OnPose = std::function<void(const HeadQuat &)>;
    // Called on the receiver thread at least every `tick_ms` (packet or not).
    using OnTick = std::function<void()>;

    PoseReceiver(uint16_t port, OnPose on_pose, OnTick on_tick, int tick_ms = 8)
        : port_(port), on_pose_(std::move(on_pose)), on_tick_(std::move(on_tick)), tick_ms_(tick_ms) {}

    ~PoseReceiver() { stop(); }

    bool start() {
#ifdef _WIN32
        WSADATA wsa;
        if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return false;
        wsa_ = true;
#endif
        sock_ = socket(AF_INET, SOCK_DGRAM, 0);
        if (sock_ == kBadSock) return false;

        sockaddr_in addr;
        std::memset(&addr, 0, sizeof(addr));
        addr.sin_family = AF_INET;
        addr.sin_port = htons(port_);
        inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);  // loopback only
        if (bind(sock_, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) != 0) {
            sock_close(sock_);
            sock_ = kBadSock;
            return false;
        }
        set_timeout(tick_ms_);
        running_ = true;
        thread_ = std::thread([this] { loop(); });
        return true;
    }

    void stop() {
        if (running_.exchange(false)) {
            if (thread_.joinable()) thread_.join();
        }
        if (sock_ != kBadSock) {
            sock_close(sock_);
            sock_ = kBadSock;
        }
#ifdef _WIN32
        if (wsa_) { WSACleanup(); wsa_ = false; }
#endif
    }

    uint64_t packets() const { return packets_.load(); }

private:
    void set_timeout(int ms) {
#ifdef _WIN32
        DWORD t = static_cast<DWORD>(ms);
        setsockopt(sock_, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&t), sizeof(t));
#else
        timeval tv;
        tv.tv_sec = ms / 1000;
        tv.tv_usec = (ms % 1000) * 1000;
        setsockopt(sock_, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
#endif
    }

    void loop() {
        using clock = std::chrono::steady_clock;
        auto last_tick = clock::now();
        bool have_seq = false;
        uint32_t last_seq = 0;
        char buf[256];

        while (running_) {
            int n = static_cast<int>(recv(sock_, buf, sizeof(buf), 0));  // times out after tick_ms
            if (n == static_cast<int>(sizeof(WirePacket))) {
                WirePacket p;
                std::memcpy(&p, buf, sizeof(p));
                if (std::memcmp(p.magic, "VRQ1", 4) == 0) {
                    // Drop reordered packets, but accept a big jump back (host restarted).
                    int32_t d = static_cast<int32_t>(p.seq - last_seq);
                    bool stale = have_seq && d <= 0 && d > -1000;
                    if (!stale) {
                        have_seq = true;
                        last_seq = p.seq;
                        HeadQuat q;
                        q.x = p.q[0]; q.y = p.q[1]; q.z = p.q[2]; q.w = p.q[3];
                        packets_++;
                        if (on_pose_) on_pose_(q);
                    }
                }
            }
            auto now = clock::now();
            if (now - last_tick >= std::chrono::milliseconds(tick_ms_)) {
                last_tick = now;
                if (on_tick_) on_tick_();
            }
        }
    }

    uint16_t port_;
    OnPose on_pose_;
    OnTick on_tick_;
    int tick_ms_;
    sock_t sock_ = kBadSock;
    std::thread thread_;
    std::atomic<bool> running_{false};
    std::atomic<uint64_t> packets_{0};
#ifdef _WIN32
    bool wsa_ = false;
#endif
};
