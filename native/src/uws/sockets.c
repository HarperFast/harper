// uSockets keeps a context's socket list in a struct only its own sources see.
#include "internal/internal.h"

int uws_context_has_sockets(struct us_socket_context_t *context) {
	return context->head_sockets != 0;
}
