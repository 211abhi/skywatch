'use client';

import { useRef, useState } from 'react';
import { API } from '@/lib/api';

const SERVER = 'docker run -d --name mediamtx -p 1935:1935 -p 8554:8554 bluenviron/mediamtx:1';

function Copy({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  return (
    <div className="copy">
      <code>{text}</code>
      <button type="button" className="quiet" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

/** The command that sends video from another network to one source. */
export function SendHelp({ path, name }: { path: string; name: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState('');
  const open = () => {
    setTarget(new URL(`${API}${path}/live.m3u8`, location.href).href);
    dialog.current?.showModal();
  };
  const send = `-c:v copy -an -f hls -hls_time 4 -hls_list_size 3 -ignore_io_errors 1 -method PUT "${target}"`;
  return (
    <>
      <button type="button" className="quiet" onClick={open}>How to send</button>
      <dialog ref={dialog} className="help" aria-label={`Send video to ${name}`} onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}>
        <div className="stack">
          <div className="row between">
            <h1>Send video to <em>{name}</em></h1>
            <button type="button" onClick={() => dialog.current?.close()}>Close</button>
          </div>
          <p>Run one of these on a computer in the camera’s network. It sends about 4 seconds of video at a time over the normal web connection, so no ports have to be opened. It needs <code>ffmpeg</code>; on Windows, install it with:</p>
          <Copy text="winget install Gyan.FFmpeg" />
          <section>
            <h2>From a camera</h2>
            <p>Replace the first address with your camera’s.</p>
            <Copy text={`ffmpeg -rtsp_transport tcp -i "rtsp://USER:PASSWORD@192.168.1.20:554/stream1" ${send}`} />
          </section>
          <section>
            <h2>From a drone app</h2>
            <p>Start this first. Then choose RTMP in the drone app and enter <code>rtmp://THIS-COMPUTER’S-ADDRESS:1935/live/drone</code>.</p>
            <Copy text={`ffmpeg -listen 1 -i "rtmp://0.0.0.0:1935/live/drone" ${send}`} />
          </section>
          <p className="small muted">Keep the window open while sending, and run the command again if it stops. Seconds that can’t be delivered are lost. The address contains a key for this source only: anyone who has it can send video to it, but can’t see or change anything. Alerts come about 5 to 10 seconds after the fact, because a piece is sent when it is complete.</p>
        </div>
      </dialog>
    </>
  );
}

/** A button that opens the instructions for connecting a live stream. */
export function LiveHelp() {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button type="button" onClick={() => dialog.current?.showModal()}>Live stream setup</button>
      <dialog ref={dialog} className="help" aria-labelledby="live-help" onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}>
        <div className="stack">
          <div className="row between">
            <h1 id="live-help">Connect a <em>live stream</em></h1>
            <button type="button" onClick={() => dialog.current?.close()}>Close</button>
          </div>
          <p>Skywatch opens an address and watches what plays there. So you need the stream’s address, and the camera must be reachable from the computer that runs Skywatch.</p>

          <section>
            <h2>IP or security camera</h2>
            <ol>
              <li>Turn on RTSP in the camera’s own app or settings page.</li>
              <li>Find its RTSP address in the manual. It differs per brand and usually looks like this:<Copy text="rtsp://USER:PASSWORD@192.168.1.20:554/stream1" /></li>
              <li>If the password has characters such as @ : / or #, write them URL-encoded. For example, @ becomes %40.</li>
            </ol>
          </section>

          <section>
            <h2>Drone</h2>
            <p>Drone apps such as DJI Fly and DJI Pilot 2 send video out over RTMP, so a small relay has to receive it.</p>
            <ol>
              <li>Start the relay on this computer, in a terminal:<Copy text={SERVER} /></li>
              <li>Find this computer’s network address: run <code>ipconfig</code> and look for “IPv4 Address”. Allow the relay through the firewall if Windows asks.</li>
              <li>In the drone app, open live streaming, choose RTMP, and enter this with your own address:<Copy text="rtmp://YOUR-COMPUTER-ADDRESS:1935/drone" /></li>
              <li>In Skywatch, use this as the stream address:<Copy text="rtsp://host.docker.internal:8554/drone" /></li>
            </ol>
            <p className="small muted">The relay has no password, so use it on a network you trust. Stop it with <code>docker rm -f mediamtx</code>.</p>
          </section>

          <section>
            <h2>Skywatch runs on a server elsewhere</h2>
            <p>A server on the internet can’t reach a camera or drone in your own network. Choose <strong>Add video source</strong>, then <strong>Send a live stream from my network</strong>. The new source’s <strong>How to send</strong> button shows the command to run next to the camera.</p>
          </section>

          <section>
            <h2>Phone, for a quick test</h2>
            <p>Install an app that turns the phone into an RTSP or HTTP camera, start it on the same Wi-Fi, and use the address it shows.</p>
          </section>

          <section>
            <h2>Then, in Skywatch</h2>
            <ol>
              <li>Choose <strong>Add video source</strong>, then <strong>Connect a live stream</strong>.</li>
              <li>Paste the address and connect while the view is clear: the first frame becomes the background.</li>
              <li>Keep the camera still. A moving camera makes everything look like a change.</li>
            </ol>
          </section>

          <section>
            <h2>If it stays on “reconnecting”</h2>
            <ul>
              <li>Open the address in VLC (Media, Open Network Stream). If VLC can’t play it, the address, password or network is the problem.</li>
              <li>Streams on this same computer need <code>host.docker.internal</code> in place of <code>localhost</code>, because Skywatch runs in a container.</li>
              <li>Addresses can start with rtsp, rtmp, srt, udp or http(s). A web page that shows a video is not a stream address.</li>
            </ul>
          </section>
        </div>
      </dialog>
    </>
  );
}
