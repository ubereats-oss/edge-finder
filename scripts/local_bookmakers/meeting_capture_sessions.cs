using System;
using System.Runtime.InteropServices;
// Query session state without opening a capture stream.
public static class WindowsCaptureSessions {
  const int CaptureFlow = 1;
  const uint ActiveEndpoint = 1;
  const int ActiveSession = 1;
  const uint ClassContextAll = 23;
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DeviceEnumerator {}
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
  interface IDeviceEnumerator {
    void EnumAudioEndpoints(int flow, uint stateMask, out IDeviceCollection devices);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
  interface IDeviceCollection {
    void GetCount(out uint count);
    void Item(uint index, out IDevice device);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("D666063F-1587-4E43-81F1-B948E807363F")]
  interface IDevice {
    void Activate(ref Guid iid, uint context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")]
  interface ISessionManager {
    // These two inherited slots precede GetSessionEnumerator in IAudioSessionManager2.
    void GetAudioSessionControl(ref Guid session, uint flags, out ISession control);
    void GetSimpleAudioVolume(ref Guid session, uint flags, [MarshalAs(UnmanagedType.IUnknown)] out object volume);
    void GetSessionEnumerator(out ISessions sessions);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8")]
  interface ISessions {
    void GetCount(out int count);
    void GetSession(int index, out ISession session);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD")]
  interface ISession {
    void GetState(out int state);
  }
  static void Release(object value) { if (value != null) Marshal.ReleaseComObject(value); }
  public static bool IsMicrophoneActive() {
    var enumerator = (IDeviceEnumerator)new DeviceEnumerator();
    IDeviceCollection devices = null;
    bool readFailed = false;
    try {
      enumerator.EnumAudioEndpoints(CaptureFlow, ActiveEndpoint, out devices);
      uint deviceCount;
      devices.GetCount(out deviceCount);
      for (uint index = 0; index < deviceCount; index++) {
        IDevice device = null;
        object manager = null;
        ISessions sessions = null;
        try {
          devices.Item(index, out device);
          var iid = typeof(ISessionManager).GUID;
          device.Activate(ref iid, ClassContextAll, IntPtr.Zero, out manager);
          ((ISessionManager)manager).GetSessionEnumerator(out sessions);
          int sessionCount;
          sessions.GetCount(out sessionCount);
          for (int item = 0; item < sessionCount; item++) {
            ISession session = null;
            try {
              sessions.GetSession(item, out session);
              int state;
              session.GetState(out state);
              if (state == ActiveSession) return true;
            } catch (COMException) { readFailed = true; }
            finally { Release(session); }
          }
        } catch (COMException) { readFailed = true; }
        finally { Release(sessions); Release(manager); Release(device); }
      }
    } finally { Release(devices); Release(enumerator); }
    if (readFailed) throw new InvalidOperationException("Sessões de captura incompletas.");
    return false;
  }
}
