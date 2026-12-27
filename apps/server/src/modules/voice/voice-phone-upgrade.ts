import type { INestApplication } from '@nestjs/common';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { PHONE_STREAM_PATH, VoicePhoneService } from './voice-phone.service';

/** 통화 음성 주소의 통화 ID. 다른 주소면 ''. */
function streamCallId(url: string | undefined): string {
  const path = (url ?? '').split('?')[0];
  const at = path.lastIndexOf(PHONE_STREAM_PATH);
  return at < 0 ? '' : path.slice(at + PHONE_STREAM_PATH.length);
}

const refuse = (socket: Duplex, status: string) =>
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

/**
 * KAT Cloud 가 통화 음성을 보내는 WebSocket — AWB 가 받는 유일한 WebSocket 이다. 접속은 VoicePhoneService 가 통화와
 * KAT 의 서명을 확인한 뒤에만 연다. 음성 조각 하나는 300바이트가 안 되므로 메시지 크기를 작게 막는다.
 */
export function applyPhoneStream(app: INestApplication) {
  const phone = app.get(VoicePhoneService);
  const server: Server & { shouldUpgradeCallback?: (request: IncomingMessage) => boolean } = app.getHttpServer();
  const sockets = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: 64 * 1024 });
  // upgrade 리스너가 하나라도 있으면 Node 는 `Upgrade` 헤더가 붙은 모든 요청을 여기로 보낸다. 이 주소가 아닌 요청은
  // 예전처럼 보통 요청으로 처리하게 둔다(Node 24.9 이상. 그보다 낮으면 아래에서 404 로 답한다).
  server.shouldUpgradeCallback = (request) => !!streamCallId(request.url);
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const id = streamCallId(request.url);
    if (!id) return refuse(socket, '404 Not Found');
    phone.acceptStream(id, request.headers).then(
      (stream) => {
        if (!stream) return refuse(socket, '403 Forbidden');
        socket.once('close', stream.release);
        if (socket.destroyed) return stream.release();
        sockets.handleUpgrade(request, socket, head, (line) => stream.open(line));
      },
      () => refuse(socket, '503 Service Unavailable'),
    );
  });
}
