import { defineWebSocketHandler } from 'nitro'

export default defineWebSocketHandler({
  open(peer) {
    peer.send('neem-websocket-ready')
  },
})
