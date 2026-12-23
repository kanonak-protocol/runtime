module github.com/kanonak-protocol/runtime/fuzz/drivers/go

go 1.25.0

require github.com/kanonak-protocol/runtime/kanonak-canonical/go v1.3.1

require (
	github.com/kanonak-protocol/runtime/kanonak-expression/go v1.0.0
	golang.org/x/text v0.37.0 // indirect
)

replace github.com/kanonak-protocol/runtime/kanonak-canonical/go => ../../../kanonak-canonical/go

replace github.com/kanonak-protocol/runtime/kanonak-expression/go => ../../../kanonak-expression/go
