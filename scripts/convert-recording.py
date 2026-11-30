#!/usr/bin/env python3
"""Convert a local WebM recording to a new mono, 64 kbps MP3 using external ffmpeg."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def verify_mp3(path):
    """Verify every MPEG Layer III frame is mono and constant 64 kbps."""
    mpeg1_bitrates = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0)
    mpeg2_bitrates = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0)
    base_rates = (44100, 48000, 32000)
    size = path.stat().st_size
    position = 0
    frames = 0
    sample_rate = None
    with path.open('rb') as audio:
        while position < size:
            header = audio.read(4)
            if len(header) != 4 or header[0] != 0xff or header[1] & 0xe0 != 0xe0:
                raise ValueError(f'Invalid MP3 frame at byte {position}')
            version = (header[1] >> 3) & 3
            layer = (header[1] >> 1) & 3
            rate_index = (header[2] >> 2) & 3
            bitrate_index = header[2] >> 4
            if version == 1 or layer != 1 or rate_index == 3:
                raise ValueError(f'Unsupported MP3 frame at byte {position}')
            bitrate = (mpeg1_bitrates if version == 3 else mpeg2_bitrates)[bitrate_index]
            rate = base_rates[rate_index] // (1 if version == 3 else 2 if version == 2 else 4)
            if bitrate != 64 or header[3] >> 6 != 3 or (sample_rate is not None and rate != sample_rate):
                raise ValueError('Output is not constant 64 kbps mono MP3')
            sample_rate = rate
            length = (144000 if version == 3 else 72000) * bitrate // rate + ((header[2] >> 1) & 1)
            if length < 4 or position + length > size:
                raise ValueError(f'Truncated MP3 frame at byte {position}')
            audio.seek(length - 4, os.SEEK_CUR)
            position += length
            frames += 1
    if not frames:
        raise ValueError('MP3 output is empty')
    return {'frames': frames, 'sample_rate': sample_rate, 'bitrate_kbps': 64, 'channels': 1}


def convert_recording(source, destination, ffmpeg='ffmpeg'):
    source = Path(source).resolve(strict=True)
    requested_destination = Path(destination).absolute()
    destination = requested_destination.parent.resolve(strict=True) / requested_destination.name
    if not source.is_file():
        raise ValueError('Input must be an existing local file')
    if destination.suffix.lower() != '.mp3':
        raise ValueError('Output filename must end in .mp3')
    if source == destination or destination.exists() or destination.is_symlink():
        raise FileExistsError('Output already exists; the source and existing files will not be overwritten')
    if not destination.parent.is_dir():
        raise ValueError('Output directory does not exist')
    executable = shutil.which(ffmpeg)
    if not executable:
        raise FileNotFoundError('ffmpeg is required; install or provide an approved local build with libmp3lame')

    temporary_directory = Path(tempfile.mkdtemp(prefix='.silent-notetaker-', dir=destination.parent))
    temporary = None
    try:
        fd, temporary_name = tempfile.mkstemp(suffix='.mp3', dir=temporary_directory)
        temporary = Path(temporary_name)
        with os.fdopen(fd, 'wb') as output:
            result = subprocess.run([
                executable, '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror',
                '-protocol_whitelist', 'file,pipe', '-f', 'matroska', '-i', str(source),
                '-map', '0:a:0', '-vn', '-map_metadata', '-1', '-ac', '1',
                '-c:a', 'libmp3lame', '-b:a', '64k', '-id3v2_version', '0',
                '-write_id3v1', '0', '-write_xing', '0', '-f', 'mp3', 'pipe:1',
            ], stdout=output, stderr=subprocess.PIPE, text=True, check=False)
            output.flush()
            os.fsync(output.fileno())
        if result.returncode:
            raise RuntimeError(f'Local conversion failed: {result.stderr.strip()}')
        metadata = verify_mp3(temporary)
        check = subprocess.run([
            executable, '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror',
            '-protocol_whitelist', 'file,pipe', '-f', 'mp3', '-i', str(temporary),
            '-map', '0:a:0', '-f', 'null', '-',
        ], capture_output=True, text=True, check=False)
        if check.returncode:
            raise RuntimeError(f'Converted MP3 could not be decoded: {check.stderr.strip()}')
        os.link(temporary, destination)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        temporary_directory.rmdir()
    return metadata


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', help='Downloaded local WebM recording')
    parser.add_argument('destination', help='New .mp3 file; existing files are never overwritten')
    args = parser.parse_args()
    try:
        metadata = convert_recording(args.source, args.destination)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f'Conversion failed; the original recording was not modified: {error}\n')
    print(f"Created a mono 64 kbps MP3 ({metadata['sample_rate']} Hz, {metadata['frames']} frames).")


if __name__ == '__main__':
    main()
