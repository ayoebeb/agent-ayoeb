package domain

// StorageTable is one database table's size, estimated from a sample.
type StorageTable struct {
	Name        string
	Rows        int64
	ApproxBytes int64
}

// StorageUsage is how the database uses its file.
type StorageUsage struct {
	// FreeBytes is space inside the file that holds no data.
	FreeBytes int64
	// Tables are ordered from biggest to smallest.
	Tables []StorageTable
}
