import socket, struct, sys, time
PACKET = struct.Struct("<4sI4fd")   # same as host/host.py
port = int(sys.argv[1]) if len(sys.argv) > 1 else 9876
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
a = ("127.0.0.1", port)
time.sleep(0.3)
for i in range(1, 11):
    s.sendto(PACKET.pack(b"VRQ1", i, 0.0, 0.1 * i, 0.0, 0.99, i * 16.0), a)
    time.sleep(0.02)
s.sendto(PACKET.pack(b"VRQ1", 5, 0, 0, 0, 1, 0.0), a)      # reordered: must be dropped
s.sendto(PACKET.pack(b"XXXX", 99, 0, 0, 0, 1, 0.0), a)     # bad magic
s.sendto(b"short", a)                                      # bad size
