module github.com/kanonak-protocol/runtime/fuzz/drivers/go

go 1.26.0

require github.com/kanonak-protocol/runtime/kanonak-canonical/go v1.3.3

require (
	github.com/kanonak-protocol/runtime/kanonak-codec/go v1.0.0
	github.com/kanonak-protocol/runtime/kanonak-expression/go v1.0.0
	github.com/kanonak-protocol/runtime/kanonak-wire/go v1.0.0
	golang.org/x/text v0.42.0 // indirect
)

replace github.com/kanonak-protocol/runtime/kanonak-canonical/go => ../../../kanonak-canonical/go

replace github.com/kanonak-protocol/runtime/kanonak-codec/go => ../../../kanonak-codec/go

replace github.com/kanonak-protocol/runtime/kanonak-expression/go => ../../../kanonak-expression/go

replace github.com/kanonak-protocol/runtime/kanonak-wire/go => ../../../kanonak-wire/go
