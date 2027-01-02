//go:build windows

package hookutil

import (
	"errors"
	"syscall"
)

// Windows' "used by another process" answers: a sharing violation, a lock
// violation, and the access denied a rename gets while another process holds
// the target open.
const (
	errorAccessDenied    syscall.Errno = 5
	errorSharingViolated syscall.Errno = 32
	errorLockViolated    syscall.Errno = 33
)

func isSharingViolation(err error) bool {
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		return false
	}
	return errno == errorAccessDenied || errno == errorSharingViolated || errno == errorLockViolated
}
