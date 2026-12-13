CFLAGS ?= -O2 -Wall -Wextra
PROTO = virtual-keyboard-unstable-v1
GUARDS = ../common/endpoint.h ../common/agent-endpoint.h ../common/real-seat.h ../common/roundtrip.h
omabox-keyboard: keyboard.c $(GUARDS) $(PROTO)-client-protocol.h $(PROTO)-protocol.c
	$(CC) $(CFLAGS) $(CPPFLAGS) $(LDFLAGS) -o $@ keyboard.c $(PROTO)-protocol.c $$(pkg-config --cflags --libs wayland-client xkbcommon)
omabox-real-keyboard: keyboard.c $(GUARDS) $(PROTO)-client-protocol.h $(PROTO)-protocol.c
	$(CC) $(CFLAGS) $(CPPFLAGS) -DAGENT_REAL_SEAT $(LDFLAGS) -o $@ keyboard.c $(PROTO)-protocol.c $$(pkg-config --cflags --libs wayland-client xkbcommon)
$(PROTO)-client-protocol.h: $(PROTO).xml
	wayland-scanner client-header $< $@
$(PROTO)-protocol.c: $(PROTO).xml
	wayland-scanner private-code $< $@
clean:
	rm -f omabox-keyboard omabox-real-keyboard $(PROTO)-client-protocol.h $(PROTO)-protocol.c
.PHONY: clean
