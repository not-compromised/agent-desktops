CFLAGS ?= -O2 -Wall -Wextra
PROTO = wlr-virtual-pointer-unstable-v1
GUARDS = ../common/endpoint.h ../common/agent-endpoint.h ../common/real-seat.h ../common/roundtrip.h
omabox-pointer: pointer.c $(GUARDS) $(PROTO)-client-protocol.h $(PROTO)-protocol.c
	$(CC) $(CFLAGS) $(CPPFLAGS) $(LDFLAGS) -o $@ pointer.c $(PROTO)-protocol.c $$(pkg-config --cflags --libs wayland-client)
omabox-real-pointer: pointer.c $(GUARDS) $(PROTO)-client-protocol.h $(PROTO)-protocol.c
	$(CC) $(CFLAGS) $(CPPFLAGS) -DAGENT_REAL_SEAT $(LDFLAGS) -o $@ pointer.c $(PROTO)-protocol.c $$(pkg-config --cflags --libs wayland-client)
$(PROTO)-client-protocol.h: $(PROTO).xml
	wayland-scanner client-header $< $@
$(PROTO)-protocol.c: $(PROTO).xml
	wayland-scanner private-code $< $@
clean:
	rm -f omabox-pointer omabox-real-pointer $(PROTO)-client-protocol.h $(PROTO)-protocol.c
.PHONY: clean
