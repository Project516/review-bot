package app;

class Main {
  byte[] first(InputStream in) {
    return Reader.readChunk(in);
  }
}
