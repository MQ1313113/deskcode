// 使用 Windows PowerShell 自带 .NET 编译器生成小型 EXE；不下载工具、不改注册表。
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

public static class DeskCodeUpdateProbe
{
    public static int Main(string[] args)
    {
        string report = Environment.GetEnvironmentVariable("DC_TEST_LAUNCHES");
        string exe = Process.GetCurrentProcess().MainModule.FileName;
        string dir = Path.GetDirectoryName(exe);
        bool hold = args.Length > 0 && args[0] == "--hold";
        string line = Process.GetCurrentProcess().Id + "\t" + (hold ? "old" : "new") + "\t" + exe;
        if (!String.IsNullOrEmpty(report)) File.AppendAllText(report, line + "\n", new UTF8Encoding(false));
        if (hold)
        {
            string stop = Environment.GetEnvironmentVariable("DC_TEST_STOP");
            while (!File.Exists(stop)) Thread.Sleep(50);
        }
        else
        {
            // helper 应启动目标安装目录中的文件，且能够加载同目录的新版资源。
            string marker = Path.Combine(dir, "版本.txt");
            if (!File.Exists(marker) || File.ReadAllText(marker, Encoding.UTF8) != "新版\n") return 42;
            File.WriteAllText(Environment.GetEnvironmentVariable("DC_TEST_STARTED"), exe, new UTF8Encoding(false));
            Thread.Sleep(300);
        }
        return 0;
    }
}
