// Standalone check of PoseReceiver against packets in host.py's format.
//   g++ -std=c++17 -Isrc tests/receiver_test.cpp -o receiver_test -pthread
//   ./receiver_test 9899 &  python3 tests/send_packets.py 9899
#include <cstdio>
#include <cstdlib>
#include <thread>
#include "pose_receiver.h"

int main(int argc, char **argv) {
    uint16_t port = argc > 1 ? atoi(argv[1]) : 9876;
    int ticks = 0, got = 0;
    HeadQuat last;
    PoseReceiver r(port, [&](const HeadQuat &q) { got++; last = q; }, [&] { ticks++; });
    if (!r.start()) { fprintf(stderr, "bind failed\n"); return 2; }
    std::this_thread::sleep_for(std::chrono::seconds(2));
    r.stop();
    printf("packets=%d ticks=%d last=(%.3f %.3f %.3f %.3f)\n", got, ticks, last.x, last.y, last.z, last.w);
    // sender sends seq 1..10, a duplicate/reordered one, a bad magic and a wrong size: expect 10
    return (got == 10 && ticks > 100) ? 0 : 1;
}
