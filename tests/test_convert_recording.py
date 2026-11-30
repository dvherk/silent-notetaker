import hashlib
import importlib.util
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch


MODULE_PATH = Path(__file__).resolve().parents[1] / 'scripts' / 'convert-recording.py'
SPEC = importlib.util.spec_from_file_location('convert_recording', MODULE_PATH)
converter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(converter)


class Mp3ConversionTests(unittest.TestCase):
    def test_mp3_frame_validation_checks_mono_bitrate_and_truncation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'synthetic.mp3'
            frame = bytearray(192)
            frame[:4] = bytes([0xff, 0xfb, 0x54, 0xc0])
            path.write_bytes(frame * 2)
            self.assertEqual(converter.verify_mp3(path), {
                'frames': 2, 'sample_rate': 48000, 'bitrate_kbps': 64, 'channels': 1,
            })
            frame[3] = 0
            path.write_bytes(frame)
            with self.assertRaisesRegex(ValueError, 'mono'):
                converter.verify_mp3(path)
            frame[3] = 0xc0
            frame[2] = 0x94
            path.write_bytes(frame)
            with self.assertRaisesRegex(ValueError, '64 kbps'):
                converter.verify_mp3(path)
            frame[2] = 0x54
            path.write_bytes(frame[:-1])
            with self.assertRaisesRegex(ValueError, 'Truncated'):
                converter.verify_mp3(path)

    @unittest.skipUnless(shutil.which('ffmpeg'), 'ffmpeg is not installed')
    def test_synthetic_webm_converts_without_changing_original_or_overwriting(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'synthetic input.webm'
            output = root / 'synthetic output.mp3'
            generate = subprocess.run([
                'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
                '-c:a', 'libopus', '-b:a', '48k', '-f', 'webm', str(source),
            ], capture_output=True, text=True, check=False)
            if generate.returncode:
                self.skipTest(f'ffmpeg cannot generate synthetic Opus: {generate.stderr.strip()}')
            before = hashlib.sha256(source.read_bytes()).digest()
            metadata = converter.convert_recording(source, output)
            self.assertEqual(metadata['channels'], 1)
            self.assertEqual(metadata['bitrate_kbps'], 64)
            self.assertGreater(metadata['frames'], 1)
            self.assertEqual(hashlib.sha256(source.read_bytes()).digest(), before)
            original_output = output.read_bytes()
            with self.assertRaises(FileExistsError):
                converter.convert_recording(source, output)
            self.assertEqual(output.read_bytes(), original_output)
            self.assertEqual(hashlib.sha256(source.read_bytes()).digest(), before)
            self.assertEqual(sorted(path.name for path in root.iterdir()),
                             ['synthetic input.webm', 'synthetic output.mp3'])

    @unittest.skipUnless(shutil.which('ffmpeg'), 'ffmpeg is not installed')
    def test_invalid_input_never_creates_output_or_modifies_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'synthetic-invalid.webm'
            output = root / 'output.mp3'
            source.write_bytes(b'not a WebM recording')
            with self.assertRaises(RuntimeError):
                converter.convert_recording(source, output)
            self.assertEqual(source.read_bytes(), b'not a WebM recording')
            self.assertFalse(output.exists())
            self.assertEqual([path.name for path in root.iterdir()], ['synthetic-invalid.webm'])

    def test_existing_or_symlink_output_is_never_followed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source.mp3'
            source.write_bytes(b'synthetic original')
            with self.assertRaises(FileExistsError):
                converter.convert_recording(source, source)
            target = root / 'not-created.mp3'
            link = root / 'link.mp3'
            try:
                link.symlink_to(target)
            except OSError as error:
                self.skipTest(f'Symlink creation unavailable: {error}')
            with self.assertRaises(FileExistsError):
                converter.convert_recording(source, link)
            self.assertFalse(target.exists())
            self.assertEqual(source.read_bytes(), b'synthetic original')

    def test_missing_ffmpeg_does_not_create_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'synthetic.webm'
            source.write_bytes(b'synthetic input')
            output = root / 'output.mp3'
            with self.assertRaises(FileNotFoundError):
                converter.convert_recording(source, output, ffmpeg='nonexistent-synthetic-ffmpeg')
            self.assertFalse(output.exists())
            self.assertEqual(source.read_bytes(), b'synthetic input')

    @unittest.skipUnless(shutil.which('ffmpeg'), 'ffmpeg is not installed')
    def test_output_created_by_another_process_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'synthetic.webm'
            output = root / 'output.mp3'
            generate = subprocess.run([
                'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
                '-c:a', 'libopus', '-b:a', '48k', '-f', 'webm', str(source),
            ], capture_output=True, text=True, check=False)
            if generate.returncode:
                self.skipTest(f'ffmpeg cannot generate synthetic Opus: {generate.stderr.strip()}')
            link = converter.os.link

            def competing_output(src, dst):
                Path(dst).write_bytes(b'other process')
                link(src, dst)

            with patch.object(converter.os, 'link', side_effect=competing_output):
                with self.assertRaises(FileExistsError):
                    converter.convert_recording(source, output)
            self.assertEqual(output.read_bytes(), b'other process')
            self.assertEqual(sorted(path.name for path in root.iterdir()), ['output.mp3', 'synthetic.webm'])


if __name__ == '__main__':
    unittest.main()
