#ifndef REAL_SEAT_H
#define REAL_SEAT_H
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include <wayland-client.h>

struct real_seat_endpoint_snapshot {
    char path[PATH_MAX];
    dev_t device;
    ino_t inode;
};

static inline int real_seat_private(const char *path, struct stat *st, mode_t type) {
    return lstat(path, st) == 0 && (st->st_mode & S_IFMT) == type && st->st_uid == getuid() && !(st->st_mode & 0077);
}

static inline int real_seat_ticket_matches(const char *root, const char *ticket, const char *display) {
    char directory[PATH_MAX], file[PATH_MAX], contents[512];
    struct stat st;
    if (snprintf(directory, sizeof(directory), "%s/agent-desktop/real-seat", root) >= (int)sizeof(directory) ||
        !real_seat_private(directory, &st, S_IFDIR) ||
        snprintf(file, sizeof(file), "%s/ticket", directory) >= (int)sizeof(file) ||
        !real_seat_private(file, &st, S_IFREG) || st.st_size <= 0 || st.st_size >= (off_t)sizeof(contents)) return 0;
    int fd = open(file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return 0;
    struct stat opened;
    if (fstat(fd, &opened) || opened.st_dev != st.st_dev || opened.st_ino != st.st_ino ||
        opened.st_uid != getuid() || (opened.st_mode & 0077) || !S_ISREG(opened.st_mode)) { close(fd); return 0; }
    ssize_t n = read(fd, contents, sizeof(contents) - 1);
    close(fd);
    if (n <= 0) return 0;
    contents[n] = 0;
    char *newline = strchr(contents, '\n');
    if (!newline) return 0;
    *newline = 0;
    char *stored_display = newline + 1;
    stored_display[strcspn(stored_display, "\n")] = 0;
    return !strcmp(contents, ticket) && !strcmp(stored_display, display);
}

static inline int real_seat_snapshot(struct real_seat_endpoint_snapshot *endpoint) {
    const char *ticket = getenv("AGENT_DESKTOP_REAL_SEAT_TICKET"), *display = getenv("WAYLAND_DISPLAY");
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    if (!ticket || strlen(ticket) < 32 || strlen(ticket) > 128 || strspn(ticket, "0123456789abcdef") != strlen(ticket) ||
        !display || !*display || strlen(display) > 64 || strchr(display, '/') || !strncmp(display, "wayland-agent-", 14) ||
        !runtime || runtime[0] != '/' || getenv("WAYLAND_SOCKET") || getenv("AGENT_DESKTOP")) return 0;
    char root[PATH_MAX], socket_path[PATH_MAX];
    struct stat st;
    if (!realpath(runtime, root) || strcmp(root, runtime) || stat(root, &st) || !S_ISDIR(st.st_mode) ||
        st.st_uid != getuid() || (st.st_mode & 0027)) return 0;
    if (!real_seat_ticket_matches(root, ticket, display)) return 0;
    if (snprintf(socket_path, sizeof(socket_path), "%s/%s", root, display) >= (int)sizeof(socket_path) ||
        lstat(socket_path, &st) || !S_ISSOCK(st.st_mode) || st.st_uid != getuid()) return 0;
    if (endpoint) {
        strcpy(endpoint->path, socket_path);
        endpoint->device = st.st_dev;
        endpoint->inode = st.st_ino;
    }
    return 1;
}

static inline int real_seat_endpoint(void) {
    return real_seat_snapshot(NULL);
}

static inline struct wl_display *real_seat_connect(void) {
    struct real_seat_endpoint_snapshot before, after;
    if (!real_seat_snapshot(&before)) return NULL;
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    if (strlen(before.path) >= sizeof(address.sun_path)) return NULL;
    strcpy(address.sun_path, before.path);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return NULL;
    int rc = connect(fd, (struct sockaddr *)&address, sizeof(address));
    if (rc < 0 && errno == EINPROGRESS) {
        struct pollfd p = {.fd = fd, .events = POLLOUT};
        int error = 0;
        socklen_t length = sizeof(error);
        rc = poll(&p, 1, 1000) == 1 && getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length) == 0 && !error ? 0 : -1;
    }
    struct ucred peer;
    socklen_t length = sizeof(peer);
    if (rc < 0 || getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) < 0 ||
        peer.uid != getuid() || !real_seat_snapshot(&after) ||
        strcmp(before.path, after.path) || before.device != after.device || before.inode != after.inode) {
        close(fd);
        return NULL;
    }
    return wl_display_connect_to_fd(fd);
}
#endif
