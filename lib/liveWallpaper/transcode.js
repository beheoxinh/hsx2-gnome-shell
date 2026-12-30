// gjs -m transcode.js GIF OUTPUT.webm
//
// The VP9 copy of a GIF (renderer.js): the video hardware plays it for a fraction
// of the processor a GIF pipeline takes, without every frame in memory. Its own
// process, started with a low priority, so that the encoder's memory goes away
// with it. Frame times are kept; transparency becomes black, as it looks on the
// wallpaper. OUTPUT appears only when it is complete.
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
import GstApp from 'gi://GstApp?version=1.0';
import System from 'system';

// no look-ahead: it holds hundreds of MB and does nothing for a realtime encode
const ENCODER = 'vp9enc deadline=1 cpu-used=4 threads=2 lag-in-frames=0 end-usage=cq cq-level=20 ' +
    'target-bitrate=8000000 keyframe-max-dist=128';
// The copy must look like the GIF it takes over from. Untagged, GTK reads video
// as BT.709 gamma and draws it ~10 levels lighter, so sRGB is written into the
// file; converting through 16 bits keeps the rounding out of the colours.
const TO_YUV = 'videoconvert dither=none ! video/x-raw,format=AYUV64 ! videoconvert dither=none ! ' +
    'video/x-raw,format=I420,colorimetry=(string)2:3:7:1';
const STALL_NS = 30 * Gst.SECOND;
const QUEUE_BYTES = 32 * 1024 * 1024;
// GJS does not know how large a frame is: left to it, they pile up
const GC_BYTES = 16 * 1024 * 1024;

function transcode(input, output) {
    const source = Gst.parse_launch('filesrc name=file ! avdemux_gif ! avdec_gif ! videoconvert ! ' +
        'video/x-raw,format=RGBA ! appsink name=frames sync=false max-buffers=2 enable-last-sample=false');
    const target = Gst.parse_launch(
        `appsrc name=frames format=time max-bytes=0 ! ${TO_YUV} ! ${ENCODER} ! webmmux ! filesink name=file`);
    source.get_by_name('file').location = input;
    target.get_by_name('file').location = output;
    const frames = source.get_by_name('frames');
    const feed = target.get_by_name('frames');
    const failed = pipeline => Boolean(pipeline.get_bus().pop_filtered(Gst.MessageType.ERROR));
    const stop = result => {
        source.set_state(Gst.State.NULL);
        target.set_state(Gst.State.NULL);
        return result;
    };
    if (source.set_state(Gst.State.PLAYING) === Gst.StateChangeReturn.FAILURE)
        return stop(false);
    target.set_state(Gst.State.PLAYING);

    let count = 0, waited = 0, loose = 0;
    while (!frames.is_eos()) {
        // short waits: an error on the way never ends the stream
        const sample = frames.try_pull_sample(Gst.SECOND / 5);
        if (failed(source) || waited > STALL_NS)
            return stop(false);
        if (!sample) {
            waited += Gst.SECOND / 5;
            continue;
        }
        waited = 0;
        if (!count++)
            feed.caps = sample.get_caps();
        // waiting here, not in push_buffer: a full queue behind a dead encoder would never empty
        while (feed.get_current_level_bytes() > QUEUE_BYTES) {
            if (failed(target))
                return stop(false);
            GLib.usleep(5000);
        }
        const buffer = sample.get_buffer();
        const bytes = buffer.extract_dup(0, buffer.get_size());
        // the decoder leaves a colour behind what is transparent
        const pixels = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2);
        let seeThrough = false;
        for (let i = 0; i < pixels.length; i++) {
            if (pixels[i] >>> 24 === 0) {
                pixels[i] = 0xff000000;
                seeThrough = true;
            }
        }
        let out = buffer;
        if (seeThrough) {
            out = Gst.Buffer.new_wrapped(bytes);
            out.pts = buffer.pts;
            out.duration = buffer.duration;
        }
        if (feed.push_buffer(out) !== Gst.FlowReturn.OK)
            return stop(false);
        loose += bytes.length;
        if (loose >= GC_BYTES) {
            loose = 0;
            System.gc();
        }
    }
    // a video of one picture would be decoded over and over
    if (count < 2)
        return stop(false);
    feed.end_of_stream();
    const message = target.get_bus().timed_pop_filtered(STALL_NS,
        Gst.MessageType.EOS | Gst.MessageType.ERROR);
    return stop(message?.type === Gst.MessageType.EOS);
}

Gst.init(null);
// kept: the appsink and appsrc methods come with this typelib
void GstApp;
const [input, output] = System.programArgs;
GLib.mkdir_with_parents(GLib.path_get_dirname(output), 0o700);
// its own name: a converter left behind by an earlier renderer may still be writing
const part = `${output}.${GLib.random_int()}.part`;
let done = false;
try {
    done = transcode(input, part) && GLib.rename(part, output) === 0;
} catch (e) {
    printerr(`[live-wallpaper] ${e.message}`);
}
if (!done)
    GLib.unlink(part);
System.exit(done ? 0 : 1);
