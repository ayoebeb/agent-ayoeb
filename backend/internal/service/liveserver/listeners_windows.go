//go:build windows

package liveserver

import (
	"net"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procGetExtendedTcpTable = windows.NewLazySystemDLL("iphlpapi.dll").NewProc("GetExtendedTcpTable")

const (
	afInet                      = 2 // AF_INET: IPv4, the same family `netstat -p TCP` lists
	tcpTableOwnerPIDListener    = 3 // TCP_TABLE_OWNER_PID_LISTENER
	tcpTableMaxAttempts         = 5
	mibTCPRowOwnerPIDWordCount  = 6 // state, local addr, local port, remote addr, remote port, pid
	errorInsufficientBufferCode = 122
)

// nativeListeners lists the IPv4 listening TCP sockets with their owning pids
// by asking Windows for its TCP table directly. It returns what `netstat -ano
// -p TCP` would list, without starting a program (each start costs tens of
// milliseconds plus antivirus time). ok is false when the call failed, so the
// caller can fall back to netstat.
func nativeListeners() (listeners []Listener, ok bool) {
	size := uint32(16 * 1024)
	for range tcpTableMaxAttempts {
		buf := make([]byte, size)
		r, _, _ := procGetExtendedTcpTable.Call(
			uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)),
			0, afInet, tcpTableOwnerPIDListener, 0,
		)
		switch windows.Errno(r) {
		case 0:
			return parseTCPTableOwnerPID(buf), true
		case errorInsufficientBufferCode:
			size += size / 4 // sockets may appear between the two calls
			continue
		default:
			return nil, false
		}
	}
	return nil, false
}

// parseTCPTableOwnerPID reads a MIB_TCPTABLE_OWNER_PID: an entry count followed
// by that many rows of six 32-bit words.
func parseTCPTableOwnerPID(buf []byte) []Listener {
	if len(buf) < 4 {
		return nil
	}
	word := func(i int) uint32 { return *(*uint32)(unsafe.Pointer(&buf[i*4])) } //nolint:gosec // bounds are checked below
	count := int(word(0))
	if count < 0 || 4+count*mibTCPRowOwnerPIDWordCount*4 > len(buf) {
		return nil
	}
	res := make([]Listener, 0, count)
	for row := range count {
		base := 1 + row*mibTCPRowOwnerPIDWordCount
		addr, port, pid := word(base+1), word(base+2), word(base+5)
		// The address is stored in network order; the port is network order in
		// the low 16 bits.
		ip := net.IPv4(byte(addr), byte(addr>>8), byte(addr>>16), byte(addr>>24))
		res = append(res, Listener{
			PID:  int(pid),
			Port: int(port&0xff)<<8 | int(port>>8&0xff),
			Addr: ip.String(),
		})
	}
	return res
}
