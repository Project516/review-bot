package app;

class Reader {
  static byte[] readChunk(InputStream in) {
    return in == null ? new byte[0] : read(in);
  }
}
