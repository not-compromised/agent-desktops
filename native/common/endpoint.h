#ifndef ENDPOINT_H
#define ENDPOINT_H
#ifdef AGENT_REAL_SEAT
#include "real-seat.h"
#define endpoint_allowed real_seat_endpoint
#define endpoint_connect real_seat_connect
#define ENDPOINT_REFUSAL "refusing Wayland endpoint without an active real-seat ticket"
#define ENDPOINT_TRAPS_SIGNALS 1
#else
#include "agent-endpoint.h"
#define endpoint_allowed agent_desktop_endpoint
#define endpoint_connect agent_desktop_connect
#define ENDPOINT_REFUSAL "refusing non-agent Wayland endpoint"
#define ENDPOINT_TRAPS_SIGNALS 0
#endif
#endif
