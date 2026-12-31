// Windows の経路を固定した TCP ソケットを1組だけ管理する。TLS と本文の処理は常駐プロセスに限定。
using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Diagnostics;
using System.Threading.Tasks;

internal static class Link
{
    // netlistmgr.h の各二重インターフェース。ネットワーク名や SSID は取得しない。
    [ComImport, Guid("DCB00000-570F-4A9B-8D69-199FDBA5723B")]
    interface Manager { void Skip1(); void Skip2(); Connections GetNetworkConnections(); }
    [ComImport, Guid("DCB00006-570F-4A9B-8D69-199FDBA5723B")]
    interface Connections { void Skip1(); [PreserveSig] int Next(uint count, out Connection item, out uint fetched); }
    [ComImport, Guid("DCB00005-570F-4A9B-8D69-199FDBA5723B")]
    interface Connection {
        Network GetNetwork(); void Skip2(); void Skip3(); void Skip4(); void Skip5(); Guid GetAdapterId();
    }
    [ComImport, Guid("DCB00002-570F-4A9B-8D69-199FDBA5723B")]
    interface Network { void Skip1(); void Skip2(); void Skip3(); void Skip4(); Guid GetNetworkId(); }

    static Guid NetworkId(Guid adapter)
    {
        var cls = Type.GetTypeFromCLSID(new Guid("DCB00C01-570F-4A9B-8D69-199FDBA5723B"));
        var all = ((Manager)Activator.CreateInstance(cls)).GetNetworkConnections();
        Connection item;
        uint fetched;
        while (all.Next(1, out item, out fetched) == 0 && fetched == 1)
            if (item.GetAdapterId() == adapter) return item.GetNetwork().GetNetworkId();
        throw new InvalidOperationException();
    }

    // MIB_IPFORWARDROW の先頭5項目。アダプター番号は再起動で変わるため毎回解決する。
    [StructLayout(LayoutKind.Sequential, Size = 56)]
    struct Route { public uint Destination, Mask, Policy, NextHop; public int Index; }
    [DllImport("iphlpapi.dll")]
    static extern uint GetBestRoute(uint destination, uint source, out Route route);
    static uint Number(IPAddress ip) { return BitConverter.ToUInt32(ip.GetAddressBytes(), 0); }
    static bool Allowed(IPAddress ip)
    {
        byte[] a = ip.GetAddressBytes();
        return a.Length == 4 && (a[0] == 10 || (a[0] == 172 && a[1] >= 16 && a[1] <= 31)
            || (a[0] == 192 && a[1] == 168) || (a[0] == 100 && a[1] >= 64 && a[1] <= 127));
    }

    static string Check(IPAddress local, IPAddress remote, out int index)
    {
        bool loop = local.Equals(IPAddress.Loopback) && remote.Equals(local);
        if (!loop && (!Allowed(local) || !Allowed(remote) || local.Equals(remote))) throw new ArgumentException();
        var adapter = NetworkInterface.GetAllNetworkInterfaces().Single(n => n.OperationalStatus == OperationalStatus.Up
            && n.GetIPProperties().UnicastAddresses.Any(a => a.Address.Equals(local)));
        index = adapter.GetIPProperties().GetIPv4Properties().Index;
        Route route;
        if (GetBestRoute(Number(remote), 0, out route) != 0 || route.Index != index || route.Mask == 0)
            throw new InvalidOperationException();
        if (loop) return "loopback";
        Guid id = new Guid(adapter.Id);
        Guid profile = NetworkId(id);
        if (profile == Guid.Empty) throw new InvalidOperationException();
        return String.Join("/", id, profile, route.Destination, route.Mask, route.NextHop);
    }

    static void Pin(Socket socket, int index)
    {
        // IP_UNICAST_IF はインターフェース番号をネットワークバイト順で指定する。
        socket.SetSocketOption(SocketOptionLevel.IP, (SocketOptionName)31, IPAddress.HostToNetworkOrder(index));
    }

    static void Bridge(string[] args)
    {
        IPAddress local = IPAddress.Parse(args[0]), remote = IPAddress.Parse(args[1]);
        int index;
        string route = Check(local, remote, out index);
        if (args.Length == 2) { Console.WriteLine(route); return; }
        if (args[2] != route) throw new InvalidOperationException();
        // 待ち受け中は標準入力を読まない。常駐プロセスが異常終了した場合もポートを閉じる。
        var parent = Process.GetProcessById(Int32.Parse(args[5]));
        parent.Exited += delegate { Environment.Exit(2); };
        parent.EnableRaisingEvents = true;
        if (parent.HasExited) throw new InvalidOperationException();
        bool listen = args[3] == "listen";
        int port = Int32.Parse(args[4]);
        if (port < 1024 || port > 65535 || (!listen && args[3] != "dial")) throw new ArgumentException();
        Action guard = () => {
            int current;
            if (Check(local, remote, out current) != route || current != index) throw new InvalidOperationException();
        };
        NetworkChange.NetworkAddressChanged += delegate { Environment.Exit(2); };
        Task.Run(async () => {
            try { for (;;) { await Task.Delay(5000); guard(); } } catch { Environment.Exit(2); }
        });
        using (var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp))
        {
            socket.ExclusiveAddressUse = true;
            Pin(socket, index);
            socket.Bind(new IPEndPoint(local, listen ? port : 0));
            guard();
            Socket connected = socket;
            if (listen)
            {
                socket.Listen(2);
                Console.Error.WriteLine("waiting");
                for (;;)
                {
                    connected = socket.Accept();
                    if (((IPEndPoint)connected.RemoteEndPoint).Address.Equals(remote)) break;
                    connected.Dispose();
                }
                socket.Close();
                Pin(connected, index);
            }
            else socket.Connect(new IPEndPoint(remote, port));
            using (connected)
            using (var stream = new NetworkStream(connected))
            {
                guard();
                connected.NoDelay = true;
                Console.Error.WriteLine("ready");
                var input = Console.OpenStandardInput();
                var output = Console.OpenStandardOutput();
                Task.WaitAny(Task.Run(() => input.CopyTo(stream)), Task.Run(() => stream.CopyTo(output)));
                GC.KeepAlive(parent);
            }
        }
    }

    // 永続キーコンテナーや証明書ストアに残さず、親プロセスで DPAPI 保護して保存する。
    static void Identity(string pc)
    {
        using (var key = CngKey.Create(CngAlgorithm.ECDsaP256, null, new CngKeyCreationParameters {
            ExportPolicy = CngExportPolicies.AllowPlaintextExport }))
        using (var signer = new ECDsaCng(key))
        {
            string name = new Guid(pc).ToString() + ".invalid";
            var request = new CertificateRequest("CN=" + name, signer, HashAlgorithmName.SHA256);
            var names = new SubjectAlternativeNameBuilder();
            names.AddDnsName(name);
            request.CertificateExtensions.Add(names.Build());
            request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
            var now = DateTimeOffset.UtcNow;
            using (var cert = request.CreateSelfSigned(now.AddMinutes(-5), now.AddYears(3)))
            {
                Console.WriteLine(Convert.ToBase64String(cert.RawData));
                Console.WriteLine(Convert.ToBase64String(key.Export(CngKeyBlobFormat.Pkcs8PrivateBlob)));
            }
        }
    }

    static int Main()
    {
        try {
            var args = Console.ReadLine().Split('|');
            if (args.Length == 1) Identity(args[0]);
            else Bridge(args);
            return 0;
        } catch { return 1; }
    }
}
