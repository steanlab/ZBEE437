#!/usr/bin/env python3
"""Read-only SWire runtime probe for 437Q-N using existing nebular_debug_437 helpers."""
import time
from pathlib import Path
from serial.tools import list_ports
import serial
import usb.core
import usb.backend.libusb1
import nebular_debug_437 as nd


class Args:
    bridge_serial = None
    flash_port = None
    uart_port = None


def main():
    ports = list(list_ports.comports())
    board, flash_port, _ = nd.select_ports(ports, Args())
    try:
        import libusb_package
        backend = usb.backend.libusb1.get_backend(find_library=libusb_package.find_library)
    except ImportError:
        backend = usb.backend.libusb1.get_backend()
    device = [
        d
        for d in usb.core.find(find_all=True, idVendor=0xCAFE, idProduct=0x4012, backend=backend)
        if d.serial_number == board
    ][0]

    bench, MeasuredFlash, ConservativeFlash, reader = nd.load_tools(Path("nebular-debug-cache"))
    bench.select_825x_width(device)

    conn = serial.Serial(port=None, baudrate=2000000, timeout=0.1, write_timeout=3)
    conn.dtr, conn.rts = False, False
    conn.port = flash_port

    with conn as port:
        flash = ConservativeFlash(reader, port, device, allow_writes=False)
        reader.activate(port, 3000)
        assert reader.set_sws_auto_speed(port) and reader.set_sws_speed(port, 24000000)
        print("chip_id:", reader.sws_read_data(port, 0x7D, 3))
        print("flash_status:", hex(flash.status()))
        print("halted 0x602:", bench.block_read(reader, port, device, 0x602, 1).hex())
        print("halted 0x840000:", bench.block_read(reader, port, device, 0x840000, 32).hex())

        device.ctrl_transfer(0x40, 0x12, 0, 0, b"", timeout=2000)
        time.sleep(0.06)
        port.reset_input_buffer()
        assert reader.rd_wr_usbcom_blk(port, reader.sws_code_end())
        port.baudrate = 921600
        assert reader.set_sws_speed(port, 24000000)

        flash.checked(0x0D, [1])
        flash.checked(0xB3, [0])
        flash.checked(0x6F, [0x20])
        port.flush()
        print("Reset sent (0x6f=0x20). Polling without NRST...")

        for dt in (0.2, 0.5, 1.5, 3.0):
            time.sleep(dt)
            try:
                if not reader.set_sws_auto_speed(port):
                    print(f"t+{dt}s: NO SWIRE (auto_speed=False)")
                    continue
                st = bench.block_read(reader, port, device, 0x602, 1)
                sram0 = bench.block_read(reader, port, device, 0x840000, 32)
                gpio = bench.block_read(reader, port, device, 0x580, 32)
                clk = bench.block_read(reader, port, device, 0x60, 32)
                cpu = bench.block_read(reader, port, device, 0x600, 64)
                print(f"t+{dt}s: 0x602={st.hex()} sram0={sram0.hex()}")
                print(f"       gpio={gpio.hex()}")
                print(f"       clk={clk.hex()}")
                print(f"       cpu600={cpu.hex()}")
            except Exception as e:
                print(f"t+{dt}s: NO SWIRE ({type(e).__name__}: {e})")


if __name__ == "__main__":
    main()