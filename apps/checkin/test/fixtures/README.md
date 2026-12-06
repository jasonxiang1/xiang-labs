# Synthetic JPEG fixture

`no-metadata.jpg` is a tiny solid-color image generated locally with Pillow. It contains no personal photo, capture date or GPS metadata. Tests use it to verify that the new flow accepts a decodable JPEG with separately supplied current location and time; EXIF is no longer required.
