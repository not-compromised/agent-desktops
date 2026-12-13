#ifndef ENDPOINT_H
#define ENDPOINT_H
#ifdef AGENT_REAL_SEAT
#include "real-seat.h"
#define endpoint_allowed real_seat_endpoint
#define endpoint_connect real_seat_connect
#define ENDPOINT_REFUSAL "refusing Wayland endpoint without an active real-seat ticket"
#else
#include "agent-endpoint.h"
#define endpoint_allowed agent_desktop_endpoint
#define endpoint_connect agent_desktop_connect
#define ENDPOINT_REFUSAL "refusing non-agent Wayland endpoint"
#endif
#endif
