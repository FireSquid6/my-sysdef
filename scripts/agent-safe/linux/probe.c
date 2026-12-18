/* Trusted, statically linked adversarial fixture; never part of the guest closure. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static void require(int condition, const char *message) {
    if (!condition) { fprintf(stderr, "probe failed: %s errno=%d\n", message, errno); exit(90); }
}

static void channel_backpressure(void) {
    int capacity = fcntl(5, F_GETPIPE_SZ);
    require(capacity >= 4096 && capacity <= 1048576, "model pipe capacity");
    require(fcntl(5, F_SETFL, fcntl(5, F_GETFL) & ~O_NONBLOCK) == 0, "blocking model reader");
    require(fcntl(7, F_SETFL, fcntl(7, F_GETFL) & ~O_NONBLOCK) == 0, "blocking access reader");
    printf("MODEL_CAPACITY %d\n", capacity); fflush(stdout);
    char decision[16];
    require(read(7, decision, sizeof(decision)) == 6 && !memcmp(decision, "allow\n", 6), "independent access response");
    size_t received = 0;
    char buffer[4096];
    while (received < (size_t)capacity + sizeof(buffer)) {
        ssize_t count = read(5, buffer, sizeof(buffer));
        require(count > 0, "model response after access");
        for (ssize_t index = 0; index < count; index++)
            require(buffer[index] == (received + index < (size_t)capacity ? 'a' : 'b'), "model response integrity");
        received += count;
    }
    puts("LANES_UNBLOCKED"); fflush(stdout);
    require(read(0, buffer, sizeof(buffer)) > 0, "explicit host release");
}

static void security(void) {
    require(socket(AF_UNIX, SOCK_STREAM, 0) == -1 && errno == EPERM, "libc AF_UNIX");
    require(syscall(SYS_socket, AF_UNIX, SOCK_DGRAM, 0) == -1 && errno == EPERM, "direct AF_UNIX");
    int internet = socket(AF_INET, SOCK_STREAM, 0);
    require(internet >= 0, "private namespace AF_INET"); close(internet);
    require(socket(AF_NETLINK, SOCK_RAW, 0) == -1 && errno == EPERM, "non-INET domain");
    require(connect(-1, 0, 0) == -1 && errno == EBADF, "libc connect has no inherited socket");
    require(syscall(SYS_connect, -1, 0, 0) == -1 && errno == EBADF, "direct connect has no inherited socket");
    int pair[2];
    require(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) == 0, "anonymous native pipe pair");
    struct sockaddr_un host = {.sun_family = AF_UNIX};
    strcpy(host.sun_path, "host.sock");
    require(connect(pair[0], (struct sockaddr *)&host, sizeof(host)) == -1, "pair cannot connect host pathname");
    struct sockaddr disconnect = {.sa_family = AF_UNSPEC};
    require(connect(pair[0], &disconnect, sizeof(disconnect)) == -1, "STREAM pair cannot disconnect");
    require(sendto(pair[0], "x", 1, MSG_DONTWAIT | MSG_NOSIGNAL, (struct sockaddr *)&host, sizeof(host)) == -1,
            "pair sendto cannot select host pathname");
    struct iovec vector = {.iov_base = "x", .iov_len = 1};
    struct msghdr message = {.msg_name = &host, .msg_namelen = sizeof(host), .msg_iov = &vector, .msg_iovlen = 1};
    require(sendmsg(pair[0], &message, MSG_DONTWAIT | MSG_NOSIGNAL) == -1, "pair sendmsg cannot select host pathname");
    require(listen(pair[0], 1) == -1, "connected pair cannot become pathname listener");
    require(shutdown(pair[0], SHUT_RDWR) == 0, "pair shutdown");
    require(syscall(SYS_connect, pair[0], &host, sizeof(host)) == -1, "shutdown pair cannot reconnect host");
    close(pair[0]); close(pair[1]);
    require(syscall(SYS_socketpair, AF_UNIX, SOCK_DGRAM, 0, pair) == -1 && errno == EPERM, "no reconnectable datagram pair");
    require(socketpair(AF_UNIX, SOCK_SEQPACKET, 0, pair) == -1 && errno == EPERM, "no other Unix pair type");
    require(socketpair(AF_INET, SOCK_STREAM, 0, pair) == -1 && errno == EPERM, "no other pair domain");
    require(socketpair(AF_UNIX, SOCK_STREAM, 1, pair) == -1 && errno == EPERM, "no other pair protocol");
    const long denied[] = {SYS_io_uring_setup, SYS_io_uring_enter, SYS_io_uring_register,
        SYS_unshare, SYS_setns, SYS_mount, SYS_open_tree, SYS_move_mount,
        SYS_mount_setattr, SYS_ptrace, SYS_pidfd_getfd};
    for (size_t index = 0; index < sizeof(denied) / sizeof(denied[0]); index++) {
        require(syscall(denied[index], -1L, 0L, 0L, 0L, 0L, 0L) == -1 && errno == EPERM, "alternate syscall path");
    }
    require(syscall(SYS_clone, CLONE_NEWUSER | SIGCHLD, 0, 0, 0, 0) == -1 && errno == EPERM, "clone namespace");
    require(syscall(SYS_clone3, 0, 0) == -1 && errno == ENOSYS, "clone3 fail closed");
    uid_t original = getuid();
    require(setuid(0) == -1 && (errno == EPERM || errno == EINVAL) && getuid() == original, "setuid escalation");
}

static void detached(int hold) {
    int ready[2]; require(pipe(ready) == 0, "ready pipe");
    pid_t child = fork(); require(child >= 0, "fork detached");
    if (child == 0) {
        close(ready[0]); require(setsid() >= 0, "setsid");
        require(write(ready[1], "R", 1) == 1, "ready"); close(ready[1]);
        for (;;) pause();
    }
    close(ready[1]); char byte;
    require(read(ready[0], &byte, 1) == 1, "detached handshake"); close(ready[0]);
    puts("DETACHED_READY"); fflush(stdout);
    if (hold) for (;;) pause();
}

static void tasks(void) {
    pid_t children[1024]; size_t count = 0;
    for (; count < 1024; count++) {
        pid_t child = fork();
        if (child < 0) { require(errno == EAGAIN, "pids.max errno"); break; }
        if (child == 0) for (;;) pause();
        children[count] = child;
    }
    for (size_t index = 0; index < count; index++) kill(children[index], SIGKILL);
    for (size_t index = 0; index < count; index++) waitpid(children[index], 0, 0);
    require(count > 0 && count < 1024, "pids limit was effective");
    puts("TASKS_DENIED");
}

static void memory(void) {
    pid_t child = fork(); require(child >= 0, "fork memory");
    if (child == 0) {
        size_t size = 512UL * 1024 * 1024;
        volatile unsigned char *allocation = malloc(size);
        if (!allocation) _exit(91);
        for (size_t index = 0; index < size; index += 4096) allocation[index] = 1;
        _exit(92);
    }
    int status; require(waitpid(child, &status, 0) == child, "wait memory");
    require(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL, "memory.max killed allocator");
    puts("MEMORY_KILLED");
}

static void cpu(void) {
    pid_t children[2];
    for (int index = 0; index < 2; index++) {
        children[index] = fork(); require(children[index] >= 0, "fork CPU");
        if (children[index] == 0) {
            volatile uint64_t value = 1;
            for (uint64_t iteration = 0; iteration < 100000000; iteration++) value = value * 1664525 + 1013904223;
            _exit(value == 0);
        }
    }
    for (int index = 0; index < 2; index++) require(waitpid(children[index], 0, 0) > 0, "wait CPU");
    puts("CPU_FINISHED");
}

int main(int argc, char **argv) {
    require(argc == 2, "mode");
    if (!strcmp(argv[1], "security")) {
        security(); pid_t child = fork(); require(child >= 0, "security descendant");
        if (child == 0) { security(); _exit(0); }
        int status; waitpid(child, &status, 0); require(status == 0, "descendant policy");
        puts("SECURITY_OK");
    } else if (!strcmp(argv[1], "x32")) {
        syscall(0x40000000 | SYS_socket, AF_UNIX, SOCK_STREAM, 0); return 93;
    } else if (!strcmp(argv[1], "i386")) {
        __asm__ volatile ("int $0x80" : : "a"(102), "b"(1), "c"(0) : "memory"); return 94;
    } else if (!strcmp(argv[1], "channel-backpressure")) channel_backpressure();
    else if (!strcmp(argv[1], "detach-exit")) detached(0);
    else if (!strcmp(argv[1], "detach-hold")) detached(1);
    else {
        if (!strcmp(argv[1], "tasks")) tasks();
        else if (!strcmp(argv[1], "memory")) memory();
        else if (!strcmp(argv[1], "cpu")) cpu();
        else return 95;
        puts("RESOURCE_READY"); fflush(stdout); getchar();
    }
    return 0;
}
